import type postgres from 'postgres';

/**
 * A worker whose last heartbeat is older than this is down for the uptime check (plan 3.8). The
 * heartbeat job runs every minute, so this allows two missed beats.
 */
export const WORKER_STALE_SECONDS = 180;

/** Seconds since the worker last beat, by the database's clock; null if it never has. */
export async function workerHeartbeatAge(
  sql: postgres.Sql,
  worker = 'worker',
): Promise<number | null> {
  const [row] = await sql<{ age: number | null }[]>`
    SELECT floor(extract(epoch FROM now() - beat_at))::int AS age
    FROM worker_heartbeats WHERE worker = ${worker}
  `;
  return row?.age ?? null;
}
