import { baseEnvironmentSchema, loadEnvironment } from '@sp/config';
import { createLogger } from '@sp/domain';
import { reportError, startSentry } from '@sp/integrations';
import postgres from 'postgres';

import { heartbeatJob } from './heartbeat';
import { registerJobs } from './jobs';
import { providerEventPruneJob, rateLimitPruneJob, sessionPruneJob } from './maintenance';
import { createBoss, stopGracefully } from './queue';
import { resendEventJob } from './resend';

/**
 * Worker entry point. DATABASE_URL is the direct connection, not the pool. Jobs are registered
 * here as the tasks in docs/PROGRESS.md add them.
 */
const env = loadEnvironment(baseEnvironmentSchema);
const log = createLogger({ level: env.LOG_LEVEL, base: { service: 'worker' } });
const sentry = startSentry({ dsn: env.SENTRY_DSN, environment: env.APP_ENV, service: 'worker' });
const sql = postgres(env.DATABASE_URL, { max: 2, onnotice: () => undefined });
const boss = createBoss(env.DATABASE_URL);

boss.on('error', (error) => {
  log.error({ err: error }, 'queue error');
  if (sentry) reportError(error, { component: 'pg-boss' });
});

await boss.start();
await registerJobs(
  boss,
  [
    heartbeatJob(sql),
    rateLimitPruneJob(sql),
    sessionPruneJob(sql),
    providerEventPruneJob(sql),
    resendEventJob(sql),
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
