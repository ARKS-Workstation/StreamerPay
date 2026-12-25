import {
  bankFileStore,
  batchIsDue,
  byBankFile,
  checkReferrals,
  createSwitchReader,
  draftPayouts,
  dropOldBankFiles,
  exportPayoutBatch,
  PAYOUT_ALERTS,
  PAYOUT_EXPORT_JOB,
  PAYOUT_EXPORT_POLICY,
  payoutAlerts,
  payoutBatches,
  PayoutExportError,
  settlePayoutDetails,
  takeProviderStatuses,
  tellHeldPayees,
  type Alerter,
  type TransactionalQueue,
} from '@sp/db';
import type { Keyring } from '@sp/domain';
import { holdNotice, payoutFailedNotice } from '@sp/emails';
import type postgres from 'postgres';

import { keepAlerts } from './alerts';
import { checkDisputeRates } from './fraud-rules';
import { defineJob, type JobDefinition } from './jobs';

/**
 * The monthly payouts, as far as they go by themselves (plan 7.2): a batch is drafted on the first
 * working day of the month, handed over once a founder approved it, and watched until every transfer
 * in it is paid or has failed. The founders do the rest in the console.
 */

export interface PayoutJobDeps {
  sql: postgres.Sql;
  alerter: Alerter;
  /** Takes the notices to streamers: the send job must be known to it. */
  queue: TransactionalQueue;
  /** Opens the bank details, and seals the bank file while it waits for a founder. */
  sealing: Keyring;
  /** What a bank file is known by once it is gone. */
  accounts: Keyring;
  /** PUBLIC_ORIGIN, where a streamer finds their dashboard. */
  origin: string;
  clock?: () => Date;
}

/**
 * Drafts the batch of the month if there is none yet. The first run on the first working day does; the
 * later ones are for a month whose batch the `payout_drafting` switch or a failure has held up. Whoever
 * has a referral share to come is compared with the streamer they invited just before, and whoever has
 * many disputes gets the hold for it (27.2). Without an answer about all of them there is no batch
 * (12.3; Creator Terms 36.21).
 */
export const payoutDraftJob = ({
  sql,
  queue,
  origin,
  clock = () => new Date(),
}: Pick<PayoutJobDeps, 'sql' | 'queue' | 'origin' | 'clock'>) =>
  defineJob<Record<string, never>>({
    name: 'payout-draft',
    cron: '0 6-18 * * 1-5',
    retryLimit: 0,
    retryDelaySeconds: 1,
    handler: async (_payload, { log, requestId }) => {
      if (await createSwitchReader(sql).isPaused('payout_drafting')) return;
      const now = clock();
      if (!(await batchIsDue(sql, now))) return;
      // Bank details that begin to count today, or whose hold ends today, are paid to today.
      await settlePayoutDetails(sql, now);
      const { failed } = await checkReferrals(sql, now);
      for (const { recruitId, error } of failed) {
        log.error({ recruitId, err: error }, 'a referral check went wrong');
      }
      if (failed.length > 0) throw new Error('no batch without every referral check');
      const rates = await checkDisputeRates({ sql, queue, origin }, { requestId, now });
      for (const { creatorId, error } of rates.failed) {
        log.error({ creatorId, err: error }, 'a dispute rate could not be looked at');
      }
      if (rates.failed.length > 0) throw new Error('no batch without every dispute rate');
      const drafted = await draftPayouts(sql, now);
      if (drafted) log.info(drafted, 'payout batch drafted');
    },
  });

/**
 * Hands an approved batch over (7.2 step 3), the only job that opens bank details. What stands in the
 * way for good is on the batch for a founder to read, and trying again would not change it. Run once
 * more after it was done, which the queue does when it never heard so, it finds nobody waiting.
 */
export const payoutExportJob = ({
  sql,
  sealing,
  accounts,
  clock = () => new Date(),
}: Pick<PayoutJobDeps, 'sql' | 'sealing' | 'accounts' | 'clock'>) =>
  defineJob<{ batchId: string }>({
    name: PAYOUT_EXPORT_JOB,
    ...PAYOUT_EXPORT_POLICY,
    handler: async ({ batchId }, { log }) => {
      const provider = byBankFile(bankFileStore(sql, { sealing, accounts }, clock));
      try {
        const outcome = await exportPayoutBatch({ sql, sealing, provider, clock }, batchId);
        log.info({ batchId, outcome }, 'payout batch handed over');
      } catch (error) {
        if (!(error instanceof PayoutExportError)) throw error;
        log.error({ batchId }, 'payout batch could not be handed over');
      }
    },
  });

/**
 * Every five minutes: deletes the bank files that nobody fetched within their hour, does what time does
 * to new bank details (`settlePayoutDetails`), tells whoever is held until a founder ends it, tells the
 * founders what waits for them, and takes over what whoever pays our batches says of the transfers.
 */
export const payoutWatchJob = ({
  sql,
  alerter,
  queue,
  sealing,
  accounts,
  origin,
  clock = () => new Date(),
}: PayoutJobDeps) =>
  defineJob<Record<string, never>>({
    name: 'payout-watch',
    cron: '*/5 * * * *',
    retryLimit: 0,
    retryDelaySeconds: 1,
    expireInSeconds: 280,
    handler: async (_payload, { requestId, log }) => {
      const now = clock();
      const files = await dropOldBankFiles(sql, now);
      if (files > 0) log.info({ files }, 'bank files deleted that nobody fetched');
      await settlePayoutDetails(sql, now);
      await tellHeldPayees(sql, queue, {
        notice: (hold) => holdNotice({ ...hold, origin }),
        ...{ requestId, now },
      });
      await keepAlerts(alerter, PAYOUT_ALERTS, await payoutAlerts(sql, now));

      const provider = byBankFile(bankFileStore(sql, { sealing, accounts }, clock));
      const notice = (payout: Omit<Parameters<typeof payoutFailedNotice>[0], 'origin'>) =>
        payoutFailedNotice({ ...payout, origin });
      for (const { id: batchId, status } of await payoutBatches(sql)) {
        if (status !== 'exported') continue;
        await takeProviderStatuses(sql, provider, { queue, requestId, now }, { batchId, notice });
      }
    },
  });

export const payoutJobs = (deps: PayoutJobDeps): JobDefinition<never>[] => [
  payoutDraftJob(deps),
  payoutExportJob(deps),
  payoutWatchJob(deps),
];
