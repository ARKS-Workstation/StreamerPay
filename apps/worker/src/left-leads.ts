import { hashLeftLeads } from '@sp/db';
import type { Keyring } from '@sp/domain';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/**
 * Hashes the addresses of streamers from the form who deleted their account, every hour (Privacy Policy
 * 23.2): the closing writes one down as it is, since no key is in the database.
 */
export const leftLeadsJob = (sql: postgres.Sql, keys: Keyring) =>
  defineJob<Record<string, never>>({
    name: 'left-leads',
    cron: '41 * * * *',
    retryLimit: 2,
    retryDelaySeconds: 60,
    handler: async (_payload, { log }) => {
      const hashed = await hashLeftLeads(sql, keys);
      if (hashed > 0) log.info({ hashed }, 'hashed the addresses of leads who left');
    },
  });
