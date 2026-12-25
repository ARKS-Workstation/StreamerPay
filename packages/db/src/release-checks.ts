import type postgres from 'postgres';

/**
 * Checking stored builds (plan 8.4, AT-34). A release is registered before anyone has looked at the
 * file in the bucket. A worker takes one stored build at a time, reads it once, and says here what it
 * found. Only a file with the size and the SHA-256 that the signed manifest names lets its releases
 * be published.
 *
 * Afterwards the worker goes on looking at the builds that players get (`liveBuilds`), without
 * reading them. Once the bucket has something else under the key, nobody gets a link to it
 * (`doubtBuild`, `currentRelease`) until a worker has read that and found the right file again. In a
 * bucket that keeps versions, players go on getting the one that was checked.
 */

/** Why a stored build is not the one its manifest names: there is none, or it is another file. */
export type BuildFailure = 'missing' | 'different';

/** Why nobody gets the file of a release that was verified: also when it waits to be read again. */
export type FileProblem = BuildFailure | 'changed';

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
  /** The bucket's mark for this very file, and its version where the bucket keeps versions. */
  tag?: string;
  version?: string | null;
  writtenAt?: Date;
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
 * the ones this worker has just failed to read. No two workers read the same build at once. One that
 * players had until its file changed comes first.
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
        WHERE (hash_checking_at IS NULL OR hash_checking_at <= ${free})
          AND object_key <> ALL (${[...tried]}::text[])
          AND (file_problem = 'changed'
               OR (hash_verified_at IS NULL
                   AND (hash_failure IS NULL
                        OR (hash_failure = 'missing'
                            AND hash_failed_at <= ${minutesBefore(now, MISSING_AGAIN_MINUTES)}
                            AND NOT EXISTS (
                              SELECT FROM releases newer
                              WHERE newer.game_id = r.game_id AND newer.platform = r.platform
                                AND newer.channel = r.channel
                                AND newer.manifest_seq > r.manifest_seq)))))
        ORDER BY file_problem IS NULL, hash_failure IS NOT NULL, created_at, id
        LIMIT 1
      )
      UPDATE releases r SET hash_checking_at = ${now}
      FROM next
      WHERE r.object_key = next.object_key AND r.sha256 = next.sha256
        AND r.size_bytes = next.size_bytes
        AND (r.hash_verified_at IS NULL OR r.file_problem = 'changed')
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
 *
 * What was found holds for every release that names the same stored file. So one that players have
 * goes on being given, or no longer, as soon as anybody has read the file for another reason.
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
  const file = sql`
    file_tag = ${found?.tag ?? null}, file_written_at = ${found?.writtenAt ?? null},
    file_version = CASE WHEN ${same} THEN ${found?.version ?? null}::text ELSE file_version END
  `;
  const problem = sql`
    file_problem = CASE WHEN hash_verified_at IS NOT NULL AND NOT ${same} THEN ${failure} END,
    file_problem_at = CASE WHEN hash_verified_at IS NOT NULL AND NOT ${same}
                           THEN ${now}::timestamptz END
  `;
  const rows = await sql<{ failure: BuildFailure | null }[]>`
    WITH checked AS (
      UPDATE releases SET
        hash_checking_at = NULL,
        hash_verified_at = CASE WHEN hash_verified_at IS NOT NULL THEN hash_verified_at
                                WHEN ${same} THEN ${now}::timestamptz END,
        hash_failure = CASE WHEN hash_verified_at IS NULL AND NOT ${same} THEN ${failure} END,
        hash_failed_at = CASE WHEN hash_verified_at IS NULL AND NOT ${same}
                              THEN ${now}::timestamptz END,
        ${file}, ${problem}
      WHERE ${held(sql, check)}
      RETURNING id, coalesce(hash_failure, file_problem) AS failure
    ), others AS (
      UPDATE releases SET ${file}, ${problem}
      WHERE object_key = ${check.objectKey} AND hash_verified_at IS NOT NULL
        AND id <> ALL (${check.releaseIds}::uuid[]) AND EXISTS (SELECT FROM checked)
    )
    SELECT failure FROM checked
  `;
  const [first] = rows;
  return first ? (first.failure ?? 'verified') : 'lost';
}

/** A stored build that players of some channel get now, as it was when a worker last read it. */
export interface LiveBuild {
  objectKey: string;
  tag: string | null;
  /** The version that players get, in a bucket that keeps versions. */
  version: string | null;
  problem: FileProblem | null;
}

/** The builds behind what players have: at most one for each game, platform and channel. */
export async function liveBuilds(sql: postgres.Sql): Promise<LiveBuild[]> {
  return sql<LiveBuild[]>`
    SELECT DISTINCT ON (r.object_key)
           r.object_key AS "objectKey", r.file_tag AS tag, r.file_version AS version,
           r.file_problem AS problem
    FROM releases r
    WHERE r.published_at IS NOT NULL
      AND NOT EXISTS (
        SELECT FROM releases later
        WHERE later.game_id = r.game_id AND later.platform = r.platform
          AND later.channel = r.channel AND later.manifest_seq > r.manifest_seq
          AND later.published_at IS NOT NULL)
    ORDER BY r.object_key
  `;
}

/**
 * Says that the file of a live build is gone, or that somebody has written there since it was read.
 * From now on nobody gets it, unless the bucket still has the version that was checked: `lost` says
 * that it has not. A file that changed is read again next (`claimBuildCheck`). Nothing happens if
 * another worker has read it since this one looked.
 */
export async function doubtBuild(
  sql: postgres.Sql,
  { objectKey, tag }: LiveBuild,
  { problem, lost }: { problem: 'changed' | 'missing'; lost: boolean },
  now: Date,
): Promise<void> {
  await sql`
    UPDATE releases SET file_problem = ${problem}, file_problem_at = ${now},
                        file_version = CASE WHEN ${lost} THEN NULL ELSE file_version END
    WHERE object_key = ${objectKey} AND hash_verified_at IS NOT NULL
      AND file_tag IS NOT DISTINCT FROM ${tag}
  `;
}
