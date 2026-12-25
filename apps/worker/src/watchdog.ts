import {
  DOWNLOAD_URL_MINUTES,
  YOUTUBE_ALERT_UNITS,
  YOUTUBE_DAILY_UNITS,
  YOUTUBE_MONITORING_UNITS,
} from '@sp/config';
import { youTubeUsage, type Alert, type Alerter } from '@sp/db';
import { nextQuotaDay } from '@sp/domain';
import type postgres from 'postgres';

import { keepAlerts } from './alerts';
import { defineJob } from './jobs';

/**
 * The founder alerts watchdog (plan 3.8, defaults): every minute it looks for a job that failed in
 * the last 15 minutes, a queue whose oldest due job has waited over 15 minutes, a Stripe or
 * provider webhook event unprocessed for over 15 minutes, database connections above 80% of the
 * limit, a database that fills half of its disk (3.6), a newest release whose stored file is not the one its manifest names, or has not been
 * checked for half an hour (8.4), a release that players have whose file is not the one that was
 * checked any more (6.5), and 80% of the day's YouTube quota used (10.2). Each condition is one
 * incident: raised while it holds, cleared once it is gone.
 */

export const WATCHDOG_WINDOW_MINUTES = 15;
export const CONNECTION_ALERT_RATIO = 0.8;
/** Half the disk of the smallest database plan (docs/infra.md). A full one stops the whole shop. */
export const DATABASE_ALERT_BYTES = 5_000_000_000;
/** Longer than it takes to read the largest build. */
export const RELEASE_CHECK_MINUTES = 30;

/** The incident keys the watchdog owns, and so clears. */
export const WATCHDOG_PREFIXES = [
  'job_failed:',
  'queue_stalled:',
  'events_unprocessed:',
  'db_connections',
  'db_size',
  'release_mismatch:',
  'release_unchecked:',
  'release_file:',
  'youtube_quota',
] as const;

export interface WatchdogOptions {
  /** Overrides the server's connection limit (tests). */
  maxConnections?: number;
  /** Instead of `DATABASE_ALERT_BYTES` (tests). */
  maxBytes?: number;
  /** For the day of YouTube's quota; every other time is the database's own clock. */
  clock?: () => Date;
}

/** Every condition that holds now, as alerts. */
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

  const now = (options.clock ?? (() => new Date()))();
  const quota = await youTubeUsage(sql, now);
  if (quota.refused || quota.units >= YOUTUBE_ALERT_UNITS) {
    alerts.push({
      key: 'youtube_quota',
      title: quota.refused
        ? 'YouTube says that today’s quota is used up'
        : `${Math.round((quota.units / YOUTUBE_DAILY_UNITS) * 100)}% of today’s YouTube quota is used`,
      detail: {
        units: quota.units,
        limit: YOUTUBE_DAILY_UNITS,
        monitoringStopsAt: YOUTUBE_MONITORING_UNITS,
        startsAgainAt: nextQuotaDay(now).toISOString(),
      },
    });
  }
  // Without quota, YouTube's notices wait for the next day: that is one alert, not two.
  const waitsForQuota = quota.refused || quota.units >= YOUTUBE_MONITORING_UNITS;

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
    if (row.source === 'youtube' && waitsForQuota) continue;
    alerts.push({
      key: `events_unprocessed:${row.source}`,
      title: `${row.source} events unprocessed for over ${WATCHDOG_WINDOW_MINUTES} minutes`,
      detail: { waiting: row.waiting, oldestAt: row.oldest_at.toISOString() },
    });
  }

  // Only the newest release of a channel: whatever came before it is of no more use to anyone. A
  // check that never gets an answer shows here too, because the runs after it find nothing to do.
  const releases = await sql<
    {
      id: string;
      name: string;
      failure: 'missing' | 'different' | null;
      manifestSeq: string;
      registeredAt: Date;
    }[]
  >`
    SELECT r.id, format('%s %s (%s, %s)', g.slug, r.version, r.platform, r.channel) AS name,
           r.hash_failure AS failure, r.manifest_seq::text AS "manifestSeq",
           r.created_at AS "registeredAt"
    FROM releases r
    JOIN games g ON g.id = r.game_id
    WHERE r.hash_verified_at IS NULL
      AND (r.hash_failure IS NOT NULL
           OR r.created_at < now() - ${`${RELEASE_CHECK_MINUTES} minutes`}::interval)
      AND NOT EXISTS (
        SELECT FROM releases newer
        WHERE newer.game_id = r.game_id AND newer.platform = r.platform
          AND newer.channel = r.channel AND newer.manifest_seq > r.manifest_seq)
    ORDER BY r.id
  `;
  for (const row of releases) {
    const wrong =
      row.failure === 'missing' ? 'has no file' : 'has another file than its manifest names';
    alerts.push({
      key: `${row.failure ? 'release_mismatch' : 'release_unchecked'}:${row.id}`,
      title: row.failure
        ? `Release ${row.name} ${wrong}`
        : `Release ${row.name} has not been checked for over ${RELEASE_CHECK_MINUTES} minutes`,
      detail: { number: row.manifestSeq, registeredAt: row.registeredAt.toISOString() },
    });
  }

  alerts.push(...(await replacedBuilds(sql)));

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

  const [size] = await sql<{ bytes: string }[]>`
    SELECT pg_database_size(current_database())::text AS bytes
  `;
  const bytes = Number(size?.bytes ?? 0);
  if (bytes > (options.maxBytes ?? DATABASE_ALERT_BYTES)) {
    alerts.push({
      key: 'db_size',
      title: `The database holds more than ${Math.floor(bytes / 1e9)} GB`,
      detail: { bytes },
    });
  }
  return alerts;
}

/** What the alert says of the file of a release that players have, by what is wrong with it. */
const REPLACED = {
  changed: 'its file has changed, and nobody has read it since',
  missing: 'its file is gone from the bucket',
  different: 'the bucket has another file in its place',
} as const;

/**
 * The releases that players have, and whose file is not the one that was checked any more: somebody
 * else may have the key that writes to the bucket. Players get no link then, unless the bucket keeps
 * versions. `links` is how many they were given that may have led to the other file.
 */
async function replacedBuilds(sql: postgres.Sql): Promise<Alert[]> {
  const builds = await sql<
    {
      id: string;
      name: string;
      problem: keyof typeof REPLACED;
      kept: boolean;
      manifestSeq: string;
      writtenAt: Date | null;
      links: number;
    }[]
  >`
    SELECT r.id, format('%s %s (%s, %s)', g.slug, r.version, r.platform, r.channel) AS name,
           r.file_problem AS problem, r.file_version IS NOT NULL AS kept,
           r.manifest_seq::text AS "manifestSeq", r.file_written_at AS "writtenAt",
           (SELECT count(*)::int FROM downloads d JOIN releases given ON given.id = d.release_id
            WHERE given.object_key = r.object_key AND r.file_problem = 'different'
              AND r.file_version IS NULL
              AND d.created_at
                > r.file_written_at - ${`${DOWNLOAD_URL_MINUTES} minutes`}::interval) AS links
    FROM releases r
    JOIN games g ON g.id = r.game_id
    WHERE r.published_at IS NOT NULL
      AND (r.file_problem <> 'changed'
           OR r.file_problem_at < now() - ${`${RELEASE_CHECK_MINUTES} minutes`}::interval)
      AND NOT EXISTS (
        SELECT FROM releases later
        WHERE later.game_id = r.game_id AND later.platform = r.platform
          AND later.channel = r.channel AND later.manifest_seq > r.manifest_seq
          AND later.published_at IS NOT NULL)
    ORDER BY r.id
  `;
  return builds.map(({ id, name, problem, kept, manifestSeq, writtenAt, links }) => ({
    key: `release_file:${id}`,
    title: kept
      ? `Players still get release ${name} as it was checked, but ${REPLACED[problem]}`
      : `Nobody can download release ${name}: ${REPLACED[problem]}`,
    detail: { number: manifestSeq, writtenAt: writtenAt?.toISOString() ?? null, links },
  }));
}

/** Raises every condition that holds and clears the watchdog's incidents that no longer do. */
export async function runWatchdog(
  sql: postgres.Sql,
  alerter: Alerter,
  options: WatchdogOptions = {},
): Promise<{ raised: string[]; cleared: string[] }> {
  const alerts = await watchdogAlerts(sql, options);
  const { raised, cleared } = await keepAlerts(alerter, WATCHDOG_PREFIXES, alerts);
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
