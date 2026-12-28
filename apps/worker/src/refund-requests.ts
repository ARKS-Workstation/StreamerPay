import { followRequests, mailDeclined, type TransactionalQueue } from '@sp/db';
import type postgres from 'postgres';

import { defineJob } from './jobs';

export interface RefundRequestDeps {
  sql: postgres.Sql;
  /** Takes the emails to buyers: the send job must be known to it. */
  queue: TransactionalQueue;
  clock?: () => Date;
}

/**
 * Every five minutes: the refund requests that nobody has to press a button for (plan 6.6). One that
 * still lacks playtime 48 hours after it was asked for goes to a person, one that its buyer left
 * alone for a week has ended (Refund Policy 6.3 and 3.4), one whose buyer has deleted their account is
 * approved if our rules say yes (Buyer Terms 21.4), and a buyer whose request a founder declined gets
 * the reason by email (8.7).
 */
export const refundRequestsJob = ({ sql, queue, clock = () => new Date() }: RefundRequestDeps) =>
  defineJob<Record<string, never>>({
    name: 'refund-requests',
    cron: '*/5 * * * *',
    retryLimit: 0,
    retryDelaySeconds: 1,
    expireInSeconds: 240,
    handler: async (_payload, { requestId, log }) => {
      const now = clock();
      const { reviewed, approved, ended, failures } = await followRequests(sql, now);
      const declined = await mailDeclined(sql, queue, { requestId, now });
      if (reviewed + approved + ended + declined > 0) {
        log.info({ reviewed, approved, ended, declined }, 'followed the refund requests');
      }
      if (failures.length > 0) {
        throw new AggregateError(failures, 'a refund request could not be followed');
      }
    },
  });
