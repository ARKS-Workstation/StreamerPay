import { pruneRateLimitHits } from '@sp/db';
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
