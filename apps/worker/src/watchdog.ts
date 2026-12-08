import type { Alert, Alerter } from '@sp/db';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/**
 * The founder alerts watchdog (plan 3.8, defaults): every minute it looks for a job that failed in
 * the last 15 minutes, a queue whose oldest due job has waited over 15 minutes, a Stripe or
 * provider webhook event unprocessed for over 15 minutes, and database connections above 80% of
 * the limit. Each condition is one incident: raised while it holds, cleared once it is gone.
 */

export const WATCHDOG_WINDOW_MINUTES = 15;
export const CONNECTION_ALERT_RATIO = 0.8;

/** The incident keys the watchdog owns, and so clears. */
export const WATCHDOG_PREFIXES = [
  'job_failed:',
  'queue_stalled:',
  'events_unprocessed:',
  'db_connections',
] as const;

export interface WatchdogOptions {
  /** Overrides the server's connection limit (tests). */
  maxConnections?: number;
}

/** Every condition that holds now, as alerts. Times are the database's own clock. */
export async function watchdogAlerts(
  sql: postgres.Sql,
  options: WatchdogOptions = {},
): Promise<Alert[]> {
  const window = `${WATCHDOG_WINDOW_MINUTES} minutes`;
  const alerts: Alert[] = [];

  const failed = await sql<{ name: string; failures: number; last_failed_at: Date }[]>`
    SELECT name, count(*)::int AS failures, max(completed_on) AS last_failed_at
    FROM pgboss.job
    WHERE state = 'failed' AND completed_on > now() - ${window}::interval
    GROUP BY name ORDER BY name
  `;
  for (const row of failed) {
    alerts.push({
      key: `job_failed:${row.name}`,
      title: `Job ${row.name} failed`,
      detail: {
        failures: row.failures,
        lastFailedAt: row.last_failed_at.toISOString(),
        window: `${WATCHDOG_WINDOW_MINUTES} minutes`,
      },
    });
  }

  const stalled = await sql<{ name: string; waiting: number; oldest_due_at: Date }[]>`
    SELECT name, count(*)::int AS waiting, min(start_after) AS oldest_due_at
    FROM pgboss.job
    WHERE state IN ('created', 'retry') AND start_after < now() - ${window}::interval
    GROUP BY name ORDER BY name
  `;
  for (const row of stalled) {
    alerts.push({
      key: `queue_stalled:${row.name}`,
      title: `Queue ${row.name} has had a job waiting over ${WATCHDOG_WINDOW_MINUTES} minutes`,
      detail: { waiting: row.waiting, oldestDueAt: row.oldest_due_at.toISOString() },
    });
  }

  const events = await sql<{ source: string; waiting: number; oldest_at: Date }[]>`
    SELECT 'stripe' AS source, count(*)::int AS waiting, min(received_at) AS oldest_at
    FROM stripe_events
    WHERE processed_at IS NULL AND received_at < now() - ${window}::interval
    HAVING count(*) > 0
    UNION ALL
    SELECT provider, count(*)::int, min(received_at)
    FROM provider_events
    WHERE processed_at IS NULL AND received_at < now() - ${window}::interval
    GROUP BY provider
    ORDER BY 1
  `;
  for (const row of events) {
    alerts.push({
      key: `events_unprocessed:${row.source}`,
      title: `${row.source} events unprocessed for over ${WATCHDOG_WINDOW_MINUTES} minutes`,
      detail: { waiting: row.waiting, oldestAt: row.oldest_at.toISOString() },
    });
  }

  // Connections in use, from pg_stat_database (readable by any role, unlike the backend types in
  // pg_stat_activity), against what ordinary roles may use: the limit less those kept for
  // superusers and for pg_use_reserved_connections (PostgreSQL 16).
  const [connections] = await sql<{ used: number; limit: number }[]>`
    SELECT (SELECT coalesce(sum(numbackends), 0)::int FROM pg_stat_database) AS used,
           current_setting('max_connections')::int
             - current_setting('superuser_reserved_connections')::int
             - coalesce(current_setting('reserved_connections', true)::int, 0) AS limit
  `;
  const limit = options.maxConnections ?? connections?.limit ?? 0;
  const used = connections?.used ?? 0;
  if (limit > 0 && used > CONNECTION_ALERT_RATIO * limit) {
    alerts.push({
      key: 'db_connections',
      title: `Database connections at ${Math.round((used / limit) * 100)}% of the limit`,
      detail: { used, limit },
    });
  }
  return alerts;
}

/** Raises every condition that holds and clears the watchdog's incidents that no longer do. */
export async function runWatchdog(
  sql: postgres.Sql,
  alerter: Alerter,
  options: WatchdogOptions = {},
): Promise<{ raised: string[]; cleared: string[] }> {
  const alerts = await watchdogAlerts(sql, options);
  const raised: string[] = [];
  const failures: unknown[] = [];
  for (const alert of alerts) {
    try {
      await alerter.raise(alert);
      raised.push(alert.key);
    } catch (error) {
      failures.push(error);
    }
  }
  const active = new Set(alerts.map((alert) => alert.key));
  const cleared: string[] = [];
  for (const incident of await alerter.open(WATCHDOG_PREFIXES)) {
    if (active.has(incident.key)) continue;
    try {
      if (await alerter.clear(incident.key)) cleared.push(incident.key);
    } catch (error) {
      failures.push(error);
    }
  }
  // A notification that could not go out fails the run; the next run tries it again.
  if (failures.length > 0) throw new AggregateError(failures, 'an alert could not be raised');
  return { raised, cleared };
}

export const watchdogJob = (sql: postgres.Sql, alerter: Alerter, options: WatchdogOptions = {}) =>
  defineJob<Record<string, never>>({
    name: 'watchdog',
    cron: '* * * * *',
    retryLimit: 0,
    retryDelaySeconds: 1,
    expireInSeconds: 50,
    handler: async (_payload, context) => {
      const result = await runWatchdog(sql, alerter, options);
      if (result.raised.length > 0 || result.cleared.length > 0) {
        context.log.warn(result, 'watchdog');
      }
    },
  });
