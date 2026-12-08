import type postgres from 'postgres';

import { defineJob } from './jobs';

/** Writes the time every minute; the uptime check and the alerts watchdog read it (plan 3.8). */
export const heartbeatJob = (sql: postgres.Sql, worker = 'worker') =>
  defineJob<Record<string, never>>({
    name: 'heartbeat',
    cron: '* * * * *',
    retryLimit: 0,
    retryDelaySeconds: 1,
    expireInSeconds: 60,
    handler: async () => {
      await sql`
        INSERT INTO worker_heartbeats (worker, beat_at) VALUES (${worker}, now())
        ON CONFLICT (worker) DO UPDATE SET beat_at = EXCLUDED.beat_at
      `;
    },
  });
