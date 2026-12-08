import { ROUTE_LIMITS, type Limit, type RateLimitedRoute } from '@sp/config';
import type postgres from 'postgres';

/** Who is asking: the client IP and, where known, the account (or email, or device code). */
export interface RateLimitSubject {
  ip: string | null;
  account?: string | null;
}

export type RateLimitResult = { allowed: true } | { allowed: false; retryAfterSeconds: number };

/** Turns an IP or account into the 64-hex keyed hash a bucket stores (`hashIp` and the like). */
export type SubjectHasher = (scope: 'ip' | 'account', value: string) => string;

export interface RateLimiter {
  check(route: RateLimitedRoute, subject: RateLimitSubject, now?: Date): Promise<RateLimitResult>;
}

/**
 * The shared, Postgres-backed limiter (plan 3.10). Each limit is a fixed window counted with one
 * atomic upsert, so concurrent requests on any instance share the same count. A request with no
 * client IP (no trusted proxy header) counts in one shared "unknown" bucket, so a misconfigured
 * proxy fails safe rather than open.
 */
export function createRateLimiter(sql: postgres.Sql, hash: SubjectHasher): RateLimiter {
  const hit = async (bucket: string, limit: Limit, now: Date): Promise<RateLimitResult> => {
    const windowMs = limit.windowSeconds * 1000;
    const windowStart = new Date(Math.floor(now.getTime() / windowMs) * windowMs);
    const [row] = await sql<{ count: number }[]>`
      INSERT INTO rate_limit_hits (bucket, window_start, count) VALUES (${bucket}, ${windowStart}, 1)
      ON CONFLICT (bucket, window_start) DO UPDATE SET count = rate_limit_hits.count + 1
      RETURNING count
    `;
    if ((row?.count ?? 0) <= limit.limit) return { allowed: true };
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((windowStart.getTime() + windowMs - now.getTime()) / 1000),
    );
    return { allowed: false, retryAfterSeconds };
  };

  return {
    async check(route, subject, now = new Date()) {
      const limits: { ip?: Limit; account?: Limit } = ROUTE_LIMITS[route];
      const results: RateLimitResult[] = [];
      if (limits.ip) {
        results.push(
          await hit(`${route}:ip:${hash('ip', subject.ip ?? 'unknown')}`, limits.ip, now),
        );
      }
      if (limits.account && subject.account) {
        results.push(
          await hit(`${route}:account:${hash('account', subject.account)}`, limits.account, now),
        );
      }
      const refused = results.filter(
        (r): r is Extract<RateLimitResult, { allowed: false }> => !r.allowed,
      );
      if (refused.length === 0) return { allowed: true };
      return {
        allowed: false,
        retryAfterSeconds: Math.max(...refused.map((r) => r.retryAfterSeconds)),
      };
    },
  };
}

/** Deletes windows that ended more than a day ago; the worker runs it hourly. */
export async function pruneRateLimitHits(sql: postgres.Sql): Promise<number> {
  const deleted =
    await sql`DELETE FROM rate_limit_hits WHERE window_start < now() - interval '1 day'`;
  return deleted.count;
}
