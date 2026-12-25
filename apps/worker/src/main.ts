import {
  assetsEnvironmentSchema,
  backupEnvironmentSchema,
  baseEnvironmentSchema,
  buildsEnvironmentSchema,
  claudeEnvironmentSchema,
  companyIdentity,
  crashLogsEnvironmentSchema,
  emailEnvironmentSchema,
  loadEnvironment,
  ourHosts,
  publicOrigin,
  serviceEnvironmentSchema,
  stripeEnvironmentSchema,
  terms,
  twitchMonitoringEnvironmentSchema,
  youTubeMonitoringEnvironmentSchema,
} from '@sp/config';
import { createAlerter, founderAlertRecipients, postgresSsl, recipientState } from '@sp/db';
import { createLogger, loadKeyrings } from '@sp/domain';
import {
  alertEmailNotifier,
  backupStorage,
  buildsStorage,
  claudeClient,
  crashLogsStorage,
  createMailer,
  emailTransportFor,
  founderDigestSender,
  reportError,
  startSentry,
} from '@sp/integrations';
import postgres from 'postgres';

import { activationCheckJob } from './activation';
import { weeklyDumpJob } from './backup';
import { clearingJob } from './clearing';
import { crashLogDeleteJob } from './crash-logs';
import {
  accountCasesJob,
  founderDigestJob,
  queueRulesJob,
  replyChecksJob,
  urgentQueueJob,
} from './founder-queue';
import { disputeRatesJob, fraudFlagsJob } from './fraud-rules';
import { freeCopiesJob } from './free-copies';
import { heartbeatJob } from './heartbeat';
import { enqueue, registerJobs, transactionalQueue } from './jobs';
import {
  channelCheckPruneJob,
  deviceCodePruneJob,
  idempotencyPruneJob,
  providerEventPruneJob,
  rateLimitPruneJob,
  refreshTokenPruneJob,
  sessionPruneJob,
  signInCodePruneJob,
} from './maintenance';
import { manifestEndsJob } from './manifest-ends';
import { HOLD_RECHECK_SECONDS, messageSendJob } from './messages';
import { moneyCheckJobs } from './money-checks';
import { moneyNoticesJob } from './money-notices';
import { nudgeTriggerJob } from './nudge-triggers';
import { payoutJobs } from './payouts';
import { playtestMailJob } from './playtest-mail';
import { launchMailJob } from './launch-mail';
import { leftLeadsJob } from './left-leads';
import { createBoss, stopGracefully } from './queue';
import { recapJob } from './recaps';
import { followReferralsJob, identityChecksJob } from './referrals';
import { refundRequestsJob } from './refund-requests';
import { releaseCheckJob } from './release-check';
import { repeatSellerJob } from './repeat-sellers';
import { replyActionsJob, replyClassifyJob } from './reply-classify';
import { replyDraftJob } from './reply-draft';
import { resendEventJob } from './resend';
import { restoreListsJob } from './restore-lists';
import { retentionJob } from './retention';
import { sequenceTickJob } from './sequence';
import { sharedCopiesJob } from './shared-copies';
import { stripeJobs } from './stripe';
import { supportWaitingJob } from './support';
import { checkTemplates, messageTemplates } from './templates';
import { termsNoticesJob } from './terms';
import { twitchJobs } from './twitch';
import { variantHarmJob } from './variants';
import { watchdogJob } from './watchdog';
import { withdrawalText } from './withdrawal-text';
import { youTubeJobs } from './youtube';

/**
 * Worker entry point. DATABASE_URL is the direct connection, not the pool. Jobs are registered
 * here as the tasks in docs/PROGRESS.md add them.
 */
const env = loadEnvironment(baseEnvironmentSchema);
const emailEnv = loadEnvironment(emailEnvironmentSchema);
const claudeEnv = loadEnvironment(claudeEnvironmentSchema);
const backupEnv = loadEnvironment(serviceEnvironmentSchema.extend(backupEnvironmentSchema.shape));
const twitchEnv = loadEnvironment(twitchMonitoringEnvironmentSchema);
const youTubeEnv = loadEnvironment(youTubeMonitoringEnvironmentSchema);
const stripeEnv = loadEnvironment(stripeEnvironmentSchema);
// The weekly dump needs its own direct connection and the backups target; staging and production
// must have both (plan 3.9).
const backupTarget = backupStorage(backupEnv);
if (
  (env.APP_ENV === 'staging' || env.APP_ENV === 'production') &&
  (!backupEnv.BACKUP_DATABASE_URL || !backupTarget)
) {
  throw new Error('BACKUP_DATABASE_URL and BACKUPS_BUCKET are required');
}
const log = createLogger({ level: env.LOG_LEVEL, base: { service: 'worker' } });
const builds = buildsStorage(loadEnvironment(buildsEnvironmentSchema));
if (!builds) {
  log.warn('BUILDS_ACCESS_KEY_ID is not set: no release can be checked, so none can be published');
}
const crashLogs = crashLogsStorage(loadEnvironment(crashLogsEnvironmentSchema));
if (!crashLogs) {
  log.warn('CRASH_LOGS_ACCESS_KEY_ID is not set: the logs of deleted accounts stay for 90 days');
}
const sentry = startSentry({ dsn: env.SENTRY_DSN, environment: env.APP_ENV, service: 'worker' });
// TLS is verified against the cluster's CA certificate wherever one is bound (3.6).
// Two emails at a time hold one each while Resend answers (`SEND_PACE`), and the third is for the
// payments and all else. It is the last one that the database has to give (docs/infra.md).
const sql = postgres(env.DATABASE_URL, {
  max: 3,
  ssl: postgresSsl(env.DATABASE_CA_CERT),
  onnotice: () => undefined,
});
const boss = createBoss(env.DATABASE_URL, env.DATABASE_CA_CERT ? { ca: env.DATABASE_CA_CERT } : {});
const company = companyIdentity(emailEnv);
const mailer = createMailer({
  transport: emailTransportFor({ APP_ENV: env.APP_ENV, RESEND_API_KEY: emailEnv.RESEND_API_KEY }),
  senders: { transactional: emailEnv.EMAIL_FROM_TRANSACTIONAL, lead: emailEnv.EMAIL_FROM_LEAD },
  company,
  recipient: (email) => recipientState(sql, email),
});
// Every alert in the worker goes through this one notifier (plan 3.8).
const alerter = createAlerter(
  sql,
  alertEmailNotifier({
    mailer,
    company,
    recipients: () => founderAlertRecipients(sql),
    sentry: Boolean(sentry),
  }),
);

// Unsubscribe links in commercial mail are sealed with the sealing key (plan 3.7).
const keyrings = loadKeyrings();
const templates = messageTemplates({
  assetsOrigin: loadEnvironment(assetsEnvironmentSchema).ASSETS_ORIGIN ?? null,
  withdrawal: withdrawalText({ ...company, contactEmail: emailEnv.COMPANY_CONTACT_EMAIL }),
});
checkTemplates(templates);

boss.on('error', (error) => {
  log.error({ err: error }, 'queue error');
  if (sentry) reportError(error, { component: 'pg-boss' });
});

const origin = publicOrigin(backupEnv);

// Every queued message is rendered and sent by this one job (plan 3.7).
const sendJob = messageSendJob({
  sql,
  mailer,
  templates,
  company,
  origin,
  ourHosts: ourHosts(backupEnv),
  sealing: keyrings.sealing,
  alerter,
  // A held message that may have reached Resend is checked again later by a new job.
  defer: (messageId, requestId) =>
    enqueue(boss, sendJob, { messageId }, requestId, { startAfterSeconds: HOLD_RECHECK_SECONDS }),
});

// Claude sorts the replies people send us and drafts answers to questions (plan 11.3). The worker
// runs without a key too: every reply then goes to the founders as it is.
const claude = claudeEnv.ANTHROPIC_API_KEY
  ? claudeClient({
      apiKey: claudeEnv.ANTHROPIC_API_KEY,
      model: terms.ai_model,
      log: (usage) => log.info(usage, 'claude answered'),
    })
  : null;
if (!claude) log.warn('ANTHROPIC_API_KEY is not set: the founders sort and answer every reply');
const draftJob = replyDraftJob({
  ...{ sql, sealing: keyrings.sealing, alerter, claude },
  ourHosts: ourHosts(backupEnv),
});
const replyDeps = {
  sql,
  queue: transactionalQueue(boss, [sendJob, draftJob]),
  sealing: keyrings.sealing,
  alerter,
};

const mailQueue = transactionalQueue(boss, [sendJob]);

await boss.start();
await registerJobs(
  boss,
  [
    heartbeatJob(sql),
    rateLimitPruneJob(sql),
    sessionPruneJob(sql),
    channelCheckPruneJob(sql),
    providerEventPruneJob(sql),
    idempotencyPruneJob(sql),
    deviceCodePruneJob(sql),
    refreshTokenPruneJob(sql),
    signInCodePruneJob(sql),
    freeCopiesJob(sql),
    retentionJob(sql),
    leftLeadsJob(sql, keyrings.accountHash),
    resendEventJob(sql),
    watchdogJob(sql, alerter),
    sendJob,
    // After the send job, whose queue their messages go to.
    sequenceTickJob({ sql, queue: mailQueue, alerter }),
    playtestMailJob({ sql, queue: mailQueue, alerter }),
    launchMailJob({ sql, queue: mailQueue, alerter }),
    termsNoticesJob(sql, mailQueue),
    ...twitchJobs({ env: twitchEnv, origin, sql, boss, alerter, log }),
    ...youTubeJobs({
      ...{ env: youTubeEnv, origin, sql, boss, queue: mailQueue, alerter, log },
      ourHosts: ourHosts(backupEnv),
    }),
    ...stripeJobs({
      ...{ env: stripeEnv, origin, sql, boss, alerter, log },
      queue: transactionalQueue(boss, [sendJob]),
    }),
    clearingJob(sql),
    ...moneyCheckJobs({ sql, alerter, origin }),
    moneyNoticesJob({ sql, queue: mailQueue }),
    ...payoutJobs({
      ...{ sql, alerter, queue: mailQueue, origin },
      ...{ sealing: keyrings.sealing, accounts: keyrings.accountHash },
    }),
    identityChecksJob({ sql, alerter }),
    followReferralsJob({ sql, queue: mailQueue, origin }),
    disputeRatesJob({ sql, queue: mailQueue, origin }),
    fraudFlagsJob({ sql }),
    // Before the jobs that queue it.
    draftJob,
    replyClassifyJob({ ...replyDeps, claude }),
    replyActionsJob(replyDeps),
    activationCheckJob({ sql, queue: mailQueue, origin }),
    nudgeTriggerJob({ sql, queue: mailQueue, origin }),
    repeatSellerJob(sql),
    recapJob({ sql, queue: mailQueue }),
    queueRulesJob(sql),
    refundRequestsJob({ sql, queue: mailQueue }),
    urgentQueueJob({ sql, alerter, origin }),
    supportWaitingJob({ sql, alerter, origin }),
    replyChecksJob(sql),
    accountCasesJob(sql),
    sharedCopiesJob({ sql, alerter, origin }),
    variantHarmJob(sql),
    founderDigestJob({ sql, send: founderDigestSender({ mailer, company, origin }) }),
    ...(builds ? [releaseCheckJob(sql, builds)] : []),
    manifestEndsJob(sql, alerter),
    ...(crashLogs ? [crashLogDeleteJob(sql, crashLogs)] : []),
    ...(backupTarget ? [restoreListsJob(sql, backupTarget)] : []),
    ...(backupEnv.BACKUP_DATABASE_URL && backupTarget
      ? [
          weeklyDumpJob({
            databaseUrl: backupEnv.BACKUP_DATABASE_URL,
            storage: backupTarget,
            ...(backupEnv.PG_BIN_DIR ? { pgBin: backupEnv.PG_BIN_DIR } : {}),
            ...(env.DATABASE_CA_CERT ? { ca: env.DATABASE_CA_CERT } : {}),
          }),
        ]
      : []),
  ],
  log,
);
log.info('worker started');

let stopping = false;
const shutdown = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, 'stopping: letting running jobs finish');
  await stopGracefully(boss);
  await sql.end({ timeout: 5 });
  log.info('stopped');
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
