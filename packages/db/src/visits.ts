import type { BrowserFamily, KeyedHash } from '@sp/domain';
import type postgres from 'postgres';

/** One opening of a streamer's link, and all that is kept of it (plan 9.3, 10.6). */
export interface Visit {
  /** The code of the link, whichever code the buyer already carried. */
  codeId: string;
  /** Its `&s=` tag: for statistics, never for commission (T10). */
  tag: string | null;
  /** The game whose page it opened; null for the streamer's own page. */
  gameSlug: string | null;
  at: Date;
  /** Null when no trusted proxy named the visitor's address. */
  ip: KeyedHash | null;
  /** `deviceHash` of the browser's ID; null while visits keep none. */
  deviceHash: string | null;
  browserFamily: BrowserFamily;
}

export interface VisitOptions {
  /**
   * What tells this browser from the others in the log: its device ID, or its address and family.
   * Null for one that cannot be there yet, or cannot be told: its visit is logged as it is.
   */
  knownBy: 'device' | 'address' | null;
  /** The browser is showing the page again (`isReload`). */
  reload: boolean;
  /** How long the same browser opening the same link stays the same visit. */
  windowSeconds: number;
}

/** The start of `at`'s minute: the log is as fine as the plan counts, and no finer. */
const minuteOf = (at: Date): Date => new Date(Math.floor(at.getTime() / 60_000) * 60_000);

/**
 * Logs a visit per code, tag, game and minute (plan 9.3), unless it is one that is logged already;
 * says whether it wrote. The same browser opening the same link again within the window makes no
 * new visit, and a reload never does, however late. A game nobody knows logs nothing.
 */
export async function recordVisit(
  sql: postgres.Sql,
  visit: Visit,
  { knownBy, reload, windowSeconds }: VisitOptions,
): Promise<boolean> {
  const { codeId, tag, gameSlug, ip, deviceHash, browserFamily } = visit;
  const minute = minuteOf(visit.at);
  const since = new Date(minute.getTime() - windowSeconds * 1000);
  return sql.begin(async (tx) => {
    const browser =
      knownBy === 'device'
        ? tx`v.device_hash = ${deviceHash}`
        : knownBy === 'address'
          ? tx`v.ip_hmac = ${ip?.hash ?? null} AND v.browser_family = ${browserFamily}`
          : tx`false`;
    if (knownBy) {
      // The same browser twice at once takes turns, so that its second look finds the first.
      const name = `visits:${(knownBy === 'device' ? deviceHash : ip?.hash) ?? ''}`;
      await tx`SELECT pg_advisory_xact_lock(hashtext(${name}))`;
    }
    const written = await tx`
      INSERT INTO visits (code_id, tracking_tag, game_id, occurred_at, ip_hmac, key_version,
        device_hash, browser_family)
      SELECT ${codeId}, ${tag}, link.game_id, ${minute}, ${ip?.hash ?? null},
        ${ip?.keyVersion ?? null}, ${deviceHash}, ${browserFamily}
      FROM (SELECT (SELECT id FROM games WHERE slug = ${gameSlug}) AS game_id) link
      WHERE (${gameSlug}::text IS NULL OR link.game_id IS NOT NULL) AND NOT EXISTS (
        SELECT 1 FROM visits v
        WHERE v.code_id = ${codeId} AND v.tracking_tag IS NOT DISTINCT FROM ${tag}
          AND v.game_id IS NOT DISTINCT FROM link.game_id
          AND ${browser} AND (${reload} OR v.occurred_at > ${since})
      )
    `;
    return written.count === 1;
  });
}

/**
 * Deletes visits made before `before`, `limit` at most and the oldest first, and adds them to the
 * totals of their code, tag, game and day in the same statement: each is always in the log or in a
 * total, and never in both (`visit_counts`). Says how many there were.
 */
export async function foldVisits(
  sql: postgres.Sql,
  { before, limit }: { before: Date; limit: number },
): Promise<number> {
  const [row] = await sql<{ folded: number }[]>`
    WITH old AS (
      DELETE FROM visits
      WHERE id IN (
        SELECT id FROM visits WHERE occurred_at < ${before} ORDER BY occurred_at LIMIT ${limit}
      )
      RETURNING code_id, tracking_tag, game_id, (occurred_at AT TIME ZONE 'UTC')::date AS day
    ), added AS (
      INSERT INTO visit_totals AS t (code_id, tracking_tag, game_id, day, visits)
      SELECT code_id, tracking_tag, game_id, day, count(*) FROM old
      GROUP BY code_id, tracking_tag, game_id, day
      ON CONFLICT ON CONSTRAINT visit_totals_key DO UPDATE SET visits = t.visits + EXCLUDED.visits
    )
    SELECT count(*)::int AS folded FROM old
  `;
  return row?.folded ?? 0;
}
