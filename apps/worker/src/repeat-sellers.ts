import { recordRepeatSellers } from '@sp/db';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/**
 * Every hour: puts down which streamers have sold again (plan 11.7 S7), from the streams, videos and
 * sales that we know of by then.
 */
export const repeatSellerJob = (sql: postgres.Sql, clock: () => Date = () => new Date()) =>
  defineJob<Record<string, never>>({
    name: 'repeat-sellers',
    cron: '51 * * * *',
    retryLimit: 1,
    retryDelaySeconds: 60,
    expireInSeconds: 300,
    handler: async (_payload, { log }) => {
      const sellers = await recordRepeatSellers(sql, clock());
      if (sellers > 0) log.info({ sellers }, 'streamers sold again');
    },
  });
