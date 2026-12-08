import type postgres from 'postgres';

import { defineJob } from './jobs';

/**
 * Writes the time every minute (plan 3.8). The uptime check reads it through the web app's
 * /healthz/worker, which turns 503 once the beat is WORKER_STALE_SECONDS old: the watchdog runs in
 * this same worker, so it cannot report the worker's own death.
 */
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
