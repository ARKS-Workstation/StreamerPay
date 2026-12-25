import { releaseRiskySales } from '@sp/db';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/**
 * Every hour: sales whose refund window is over (plan 5.3, 13; Creator Terms 11.2). A run that stops
 * half way has done what it did, and the next one does the rest.
 */
export const clearingJob = (sql: postgres.Sql, clock: () => Date = () => new Date()) =>
  defineJob({
    name: 'clearing',
    cron: '7 * * * *',
    retryLimit: 2,
    retryDelaySeconds: 60,
    handler: async (_payload, { log }) => {
      const released = await releaseRiskySales(sql, clock());
      if (released > 0) log.info({ released }, 'let go of sales that had looked risky');
    },
  });
