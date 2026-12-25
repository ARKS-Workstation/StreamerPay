import {
  flagOwnPurchases,
  flagTypedCodes,
  followDisputeRates,
  followFlags,
  forgetLiveMarks,
  type DisputeHoldWords,
  type FollowedDisputeRates,
  type TransactionalQueue,
} from '@sp/db';
import { disputeHoldEndedNotice, holdNotice, limitedTierNotice } from '@sp/emails';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/** The fraud rules that look at a streamer's sales together (plan 13, P28; Creator Terms 27). */

export interface FraudRuleDeps {
  sql: postgres.Sql;
  /** Takes the notices to streamers. */
  queue: TransactionalQueue;
  /** Our own site, for the notices. */
  origin: string;
  clock?: () => Date;
}

/**
 * Holds the payouts of a streamer of whose sales too many are disputed, and lets go of them when that
 * is over. Every hour, and once more before a batch of payouts is drafted.
 */
export const checkDisputeRates = (
  { sql, queue, origin }: Omit<FraudRuleDeps, 'clock'>,
  { requestId, now }: { requestId: string; now: Date },
): Promise<FollowedDisputeRates> => {
  const words: DisputeHoldWords = {
    held: ({ since }) => holdNotice({ reason: 'disputes', since, origin }),
    ended: disputeHoldEndedNotice,
  };
  return followDisputeRates(sql, { queue, words, requestId, now });
};

export const disputeRatesJob = ({ clock = () => new Date(), ...deps }: FraudRuleDeps) =>
  defineJob({
    name: 'dispute-rates',
    cron: '52 * * * *',
    retryLimit: 2,
    retryDelaySeconds: 60,
    handler: async (_payload, { log, requestId }) => {
      const now = clock();
      const { failed, ...done } = await checkDisputeRates(deps, { requestId, now });
      const words = { limited: () => limitedTierNotice({ origin: deps.origin }) };
      const limited = await followFlags(deps.sql, { queue: deps.queue, words, requestId, now });
      if (done.held + done.released + limited > 0) {
        log.info({ ...done, limited }, 'followed disputes and the founders’ decisions');
      }
      for (const { creatorId, error } of failed) {
        log.error({ creatorId, err: error }, 'a dispute rate could not be looked at');
      }
      if (failed.length > 0) throw new Error(`${failed.length} dispute rates went wrong`);
    },
  });

/** Every day: brings codes that are used as on a coupon site, and repeated own purchases, to a founder. */
export const fraudFlagsJob = ({
  sql,
  clock = () => new Date(),
}: Pick<FraudRuleDeps, 'sql' | 'clock'>) =>
  defineJob({
    name: 'fraud-flags',
    cron: '44 5 * * *',
    retryLimit: 2,
    retryDelaySeconds: 600,
    handler: async (_payload, { log }) => {
      const now = clock();
      const codes = await flagTypedCodes(sql, now);
      const streamers = await flagOwnPurchases(sql, now);
      await forgetLiveMarks(sql, now);
      if (codes + streamers > 0) log.info({ codes, streamers }, 'flagged for the founders');
    },
  });
