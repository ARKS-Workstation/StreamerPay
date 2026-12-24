import { syncFreeCopies } from '@sp/db';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/**
 * Keeps the free copies of our games in line with what we know of each creator (plan 4.1, 9.2,
 * P14), every five minutes: it gives those that someone should have, ends those whose reason is
 * gone, and ends each playtest on the day that creators were told (Game Licence 10.6).
 */
export const freeCopiesJob = (sql: postgres.Sql) =>
  defineJob<Record<string, never>>({
    name: 'free-copies',
    cron: '2-59/5 * * * *',
    retryLimit: 1,
    retryDelaySeconds: 60,
    expireInSeconds: 240,
    handler: async (_payload, { log }) => {
      log.info(await syncFreeCopies(sql, new Date()), 'free copies are in line');
    },
  });
