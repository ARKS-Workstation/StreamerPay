import type postgres from 'postgres';

/**
 * Checking stored builds (plan 8.4, AT-34). A release is registered before anyone has looked at the
 * file in the bucket. A worker takes one stored build at a time, reads it once, and says here what it
 * found. Only a file with the size and the SHA-256 that the signed manifest names lets its releases
 * be published.
 */

/** Why a stored build is not the one its manifest names: there is none, or it is another file. */
export type BuildFailure = 'missing' | 'different';

/** One stored build to read, for every release that waits for it. */
export interface BuildCheck {
  releaseIds: string[];
  objectKey: string;
  sha256: string;
  sizeBytes: number;
  /** When the worker last said that it is still at it. */
  aliveAt: Date;
}

/** What was in the bucket. Without a hash, its size alone gave it away. */
export interface FoundBuild {
  sizeBytes: number;
  sha256: string | null;
}

/** A worker that says nothing for this long is dead, and another one may take its build. */
export const CHECK_CLAIM_MINUTES = 5;
/**
 * A file that was missing is looked for again this often, while its release is the newest of its
 * channel. A different file is not read again: it changes only when someone uploads the build
 * again, and that registers another release.
 */
export const MISSING_AGAIN_MINUTES = 10;

const minutesBefore = (now: Date, minutes: number) => new Date(now.getTime() - minutes * 60_000);

/**
 * Takes the next stored build that has to be read, or null when none is waiting. `tried` leaves out
 * the ones this worker has just failed to read. No two workers read the same build at once.
 */
export async function claimBuildCheck(
  sql: postgres.Sql,
  now: Date,
  tried: readonly string[] = [],
): Promise<BuildCheck | null> {
  const free = minutesBefore(now, CHECK_CLAIM_MINUTES);
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended('release_checks', 0))`;
    const rows = await tx<
      { id: string; objectKey: string; sha256: string; sizeBytes: string; aliveAt: Date }[]
    >`
      WITH next AS (
        SELECT object_key, sha256, size_bytes FROM releases r
        WHERE hash_verified_at IS NULL
          AND (hash_checking_at IS NULL OR hash_checking_at <= ${free})
          AND object_key <> ALL (${[...tried]}::text[])
          AND (hash_failure IS NULL
               OR (hash_failure = 'missing'
                   AND hash_failed_at <= ${minutesBefore(now, MISSING_AGAIN_MINUTES)}
                   AND NOT EXISTS (
                     SELECT FROM releases newer
                     WHERE newer.game_id = r.game_id AND newer.platform = r.platform
                       AND newer.channel = r.channel AND newer.manifest_seq > r.manifest_seq)))
        ORDER BY hash_failure IS NOT NULL, created_at, id
        LIMIT 1
      )
      UPDATE releases r SET hash_checking_at = ${now}
      FROM next
      WHERE r.object_key = next.object_key AND r.sha256 = next.sha256
        AND r.size_bytes = next.size_bytes AND r.hash_verified_at IS NULL
        AND (r.hash_checking_at IS NULL OR r.hash_checking_at <= ${free})
      RETURNING r.id, r.object_key AS "objectKey", r.sha256, r.size_bytes::text AS "sizeBytes",
                r.hash_checking_at AS "aliveAt"
    `;
    const [first] = rows;
    if (!first) return null;
    return {
      releaseIds: rows.map(({ id }) => id),
      objectKey: first.objectKey,
      sha256: first.sha256,
      sizeBytes: Number(first.sizeBytes),
      aliveAt: first.aliveAt,
    };
  });
}

/** The rows of a check, as long as it is still this worker's. A verdict ends the check as well. */
const held = (sql: postgres.Sql, check: BuildCheck) => sql`
  id = ANY (${check.releaseIds}::uuid[]) AND hash_checking_at = ${check.aliveAt}
`;

/** Says that the worker is still reading. Null when another one has taken the build meanwhile. */
export async function keepBuildCheck(
  sql: postgres.Sql,
  check: BuildCheck,
  now: Date,
): Promise<BuildCheck | null> {
  const kept = await sql<{ aliveAt: Date }[]>`
    UPDATE releases SET hash_checking_at = ${now} WHERE ${held(sql, check)}
    RETURNING hash_checking_at AS "aliveAt"
  `;
  const [first] = kept;
  return first && kept.length === check.releaseIds.length
    ? { ...check, aliveAt: first.aliveAt }
    : null;
}

/** Gives a build back unread, so that the next run can take it at once. */
export async function dropBuildCheck(sql: postgres.Sql, check: BuildCheck): Promise<void> {
  await sql`UPDATE releases SET hash_checking_at = NULL WHERE ${held(sql, check)}`;
}

/**
 * Records what was in the bucket, null for nothing. Each release is verified only if this is the
 * file its own manifest names. `lost` when another worker has taken the build meanwhile: then its
 * word counts, and nothing changes here.
 */
export async function recordBuildCheck(
  sql: postgres.Sql,
  check: BuildCheck,
  found: FoundBuild | null,
  now: Date,
): Promise<'verified' | BuildFailure | 'lost'> {
  const failure: BuildFailure = found ? 'different' : 'missing';
  const same = found?.sha256
    ? sql`(sha256 = ${found.sha256} AND size_bytes = ${found.sizeBytes})`
    : sql`false`;
  const rows = await sql<{ failure: BuildFailure | null }[]>`
    UPDATE releases SET
      hash_checking_at = NULL,
      hash_verified_at = CASE WHEN ${same} THEN ${now}::timestamptz END,
      hash_failure = CASE WHEN NOT ${same} THEN ${failure} END,
      hash_failed_at = CASE WHEN NOT ${same} THEN ${now}::timestamptz END
    WHERE ${held(sql, check)}
    RETURNING hash_failure AS failure
  `;
  const [first] = rows;
  return first ? (first.failure ?? 'verified') : 'lost';
}
