import { clearSales, proveSellers, releaseRiskySales } from '@sp/db';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/**
 * Every hour: sales whose refund window is over (plan 5.3, 13; Creator Terms 11.2). Those that had
 * looked risky are let go first, so that they clear in the same run, and whoever has come to enough of
 * them is a proven seller after it (9.11). A run that stops half way has done what it did, and the next
 * one does the rest.
 */
export const clearingJob = (sql: postgres.Sql, clock: () => Date = () => new Date()) =>
  defineJob({
    name: 'clearing',
    cron: '7 * * * *',
    retryLimit: 2,
    retryDelaySeconds: 60,
    handler: async (_payload, { log, signal }) => {
      const released = await releaseRiskySales(sql, clock());
      if (released > 0) log.info({ released }, 'let go of sales that had looked risky');
      const { failed, ...run } = await clearSales(sql, clock(), { signal });
      if (run.cleared > 0) log.info(run, 'cleared sales');
      for (const { orderId, error } of failed)
        log.error({ orderId, err: error }, 'a sale did not clear');
      const sellers = await proveSellers(sql, clock());
      if (sellers.proven > 0) log.info({ proven: sellers.proven }, 'proven sellers');
      for (const { creatorId, error } of sellers.failed)
        log.error({ creatorId, err: error }, 'a streamer could not be looked at');
      if (failed.length > 0) throw new Error(`${failed.length} sales did not clear`);
      if (sellers.failed.length > 0)
        throw new Error(`${sellers.failed.length} streamers could not be looked at`);
    },
  });
