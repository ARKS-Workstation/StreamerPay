import { pruneRateLimitHits, pruneSessions } from '@sp/db';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/** Deletes rate-limit windows older than a day (plan 3.10), at 17 minutes past each hour. */
export const rateLimitPruneJob = (sql: postgres.Sql) =>
  defineJob<Record<string, never>>({
    name: 'rate-limit-prune',
    cron: '17 * * * *',
    retryLimit: 2,
    retryDelaySeconds: 60,
    handler: async (_payload, context) => {
      const deleted = await pruneRateLimitHits(sql);
      context.log.info({ deleted }, 'pruned rate-limit windows');
    },
  });

/** Deletes sessions 30 days after they ended (plan 3.4 Auth), daily at 03:43 UTC. */
export const sessionPruneJob = (sql: postgres.Sql) =>
  defineJob<Record<string, never>>({
    name: 'session-prune',
    cron: '43 3 * * *',
    retryLimit: 2,
    retryDelaySeconds: 300,
    handler: async (_payload, context) => {
      const deleted = await pruneSessions(sql);
      context.log.info({ deleted }, 'pruned ended sessions');
    },
  });
