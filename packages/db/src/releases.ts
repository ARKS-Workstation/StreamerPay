import type postgres from 'postgres';

import { withAudit, writeAudit } from './audit';
import type { LicenceKind } from './licences';
import type { BuildFailure } from './release-checks';

/**
 * Releases (plan 8.4): builds that `release-cli` uploaded, each with the manifest the company's
 * offline release key signed. Registering one makes nothing public. Whoever calls this has checked
 * the manifest's signature, which this package cannot do.
 */

export type ReleasePlatform = 'windows' | 'macos';
export type ReleaseChannel = 'stable' | 'playtest' | 'early';

/** What the signed manifest says, in the words of its row. */
export interface NewRelease {
  game: string;
  platform: ReleasePlatform;
  channel: ReleaseChannel;
  version: string;
  manifestSeq: number;
  required: boolean;
  minSupported: string;
  sizeBytes: number;
  sha256: string;
  objectKey: string;
  /** The exact bytes that were signed. */
  manifest: Buffer;
  signature: Buffer;
  keyId: string;
}

export type RegisterResult =
  | { status: 'registered'; id: string; repeated: boolean }
  | { status: 'unknown_game' }
  /** Another release has this sequence, or a higher one. */
  | { status: 'sequence_taken'; latestSeq: number }
  /** Players already have another build under this version. */
  | { status: 'version_taken' };

/**
 * Two versions that differ only in their build label (`1.3.0+7`) are the same one to a game, which
 * then offers no update. For a query on `releases`.
 */
const sameVersion = (tx: postgres.TransactionSql, version: string) =>
  tx`split_part(version, '+', 1) = split_part(${version}, '+', 1)`;

/**
 * Registers a signed release, unverified and unpublished, with its audit row. The same manifest
 * again gets the first answer again, so a command that lost it can simply ask twice.
 */
export async function registerRelease(
  sql: postgres.Sql,
  release: NewRelease,
  by: { founderId: string; releaseTokenId: string; now: Date },
): Promise<RegisterResult> {
  return sql.begin(async (tx): Promise<RegisterResult> => {
    const [game] = await tx<{ id: string }[]>`SELECT id FROM games WHERE slug = ${release.game}`;
    if (!game) return { status: 'unknown_game' };
    // The lock that `releases_forward` (0011) takes when the row goes in. Taken here first, what is
    // read below still holds then.
    await tx`
      SELECT pg_advisory_xact_lock(hashtextextended(
        ${`release:${game.id}:${release.platform}:${release.channel}`}, 0))
    `;
    const [same] = await tx<{ id: string; manifest: Buffer }[]>`
      SELECT id, manifest FROM releases
      WHERE game_id = ${game.id} AND platform = ${release.platform}
        AND channel = ${release.channel} AND manifest_seq = ${release.manifestSeq}
    `;
    if (same?.manifest.equals(release.manifest)) {
      return { status: 'registered', id: same.id, repeated: true };
    }
    const [latest] = await tx<{ seq: string | null }[]>`
      SELECT max(manifest_seq)::text AS seq FROM releases
      WHERE game_id = ${game.id} AND platform = ${release.platform}
        AND channel = ${release.channel}
    `;
    const latestSeq = Number(latest?.seq ?? 0);
    if (release.manifestSeq <= latestSeq) return { status: 'sequence_taken', latestSeq };
    const [other] = await tx`
      SELECT 1 FROM releases
      WHERE game_id = ${game.id} AND platform = ${release.platform}
        AND ${sameVersion(tx, release.version)} AND sha256 <> ${release.sha256}
        AND published_at IS NOT NULL
      LIMIT 1
    `;
    if (other) return { status: 'version_taken' };

    const [added] = await tx<{ id: string }[]>`
      INSERT INTO releases (game_id, platform, channel, version, manifest_seq, required,
                            min_supported, size_bytes, sha256, object_key, manifest, signature,
                            key_id, created_at)
      VALUES (${game.id}, ${release.platform}, ${release.channel}, ${release.version},
              ${release.manifestSeq}, ${release.required}, ${release.minSupported},
              ${release.sizeBytes}, ${release.sha256}, ${release.objectKey}, ${release.manifest},
              ${release.signature}, ${release.keyId}, ${by.now})
      RETURNING id
    `;
    const id = added?.id ?? '';
    await writeAudit(
      tx,
      {
        actor: `founder:${by.founderId}`,
        action: 'release.register',
        entity: `release:${id}`,
        after: {
          game: release.game,
          platform: release.platform,
          channel: release.channel,
          version: release.version,
          manifestSeq: release.manifestSeq,
          required: release.required,
          sha256: release.sha256,
          keyId: release.keyId,
          releaseToken: by.releaseTokenId,
        },
      },
      by.now,
    );
    return { status: 'registered', id, repeated: false };
  });
}

/** A release as it was registered, and what has become of it. */
export interface StoredRelease {
  id: string;
  channel: ReleaseChannel;
  version: string;
  manifestSeq: number;
  sha256: string;
  objectKey: string;
  manifest: Buffer;
  signature: Buffer;
  keyId: string;
  verifiedAt: Date | null;
  /** Why the stored file is not the one the manifest names, if that is what the check found. */
  failure: BuildFailure | null;
  publishedAt: Date | null;
}

/**
 * The releases of a game on a platform, the highest sequence first: the newest hundred of each
 * channel. Null when there is no such game.
 */
export async function listReleases(
  sql: postgres.Sql,
  target: { game: string; platform: ReleasePlatform },
): Promise<StoredRelease[] | null> {
  const [game] = await sql<{ id: string }[]>`SELECT id FROM games WHERE slug = ${target.game}`;
  if (!game) return null;
  const rows = await sql<(Omit<StoredRelease, 'manifestSeq'> & { manifestSeq: string })[]>`
    SELECT r.id, channel, version, manifest_seq::text AS "manifestSeq", sha256,
           object_key AS "objectKey", manifest, signature, key_id AS "keyId",
           hash_verified_at AS "verifiedAt", hash_failure AS failure,
           published_at AS "publishedAt"
    FROM unnest(ARRAY['stable', 'playtest', 'early']) AS c (name)
    CROSS JOIN LATERAL (
      SELECT * FROM releases
      WHERE game_id = ${game.id} AND platform = ${target.platform} AND channel = c.name
      ORDER BY manifest_seq DESC
      LIMIT 100
    ) r
    ORDER BY r.manifest_seq DESC, channel
  `;
  return rows.map((row) => ({ ...row, manifestSeq: Number(row.manifestSeq) }));
}

export type PublishResult =
  | { status: 'published'; at: Date; repeated: boolean }
  | { status: 'not_found' }
  /** Nobody has seen yet that the stored file is the one the manifest names, or it is not. */
  | { status: 'not_verified'; failure: BuildFailure | null }
  /** Players already have a release with a higher sequence, and a game never goes back by itself. */
  | { status: 'superseded'; latestSeq: number }
  /** Players already have another build under this version. */
  | { status: 'version_taken' };

/**
 * Publishes a release: from now on it is what players of its channel get. Only after its stored file
 * was found to be the one its manifest names (plan 8.4, AT-34), which the table itself also insists
 * on. Whoever calls this has checked that the manifest is still good. Publishing it again changes
 * nothing.
 */
export async function publishRelease(
  sql: postgres.Sql,
  input: { releaseId: string; founderId: string; reason: string; now: Date },
): Promise<PublishResult> {
  return withAudit<PublishResult>(
    sql,
    {
      actor: `founder:${input.founderId}`,
      action: 'release.publish',
      entity: `release:${input.releaseId}`,
      reason: input.reason,
      now: input.now,
    },
    async (tx) => {
      const refuse = (result: PublishResult) => ({
        before: null,
        after: null,
        result,
        unchanged: true,
      });
      const [target] = await tx<{ gameId: string; platform: string }[]>`
        SELECT game_id AS "gameId", platform FROM releases WHERE id = ${input.releaseId}
      `;
      if (!target) return refuse({ status: 'not_found' });
      // One at a time for a game and platform: a version means one build on every channel.
      await tx`
        SELECT pg_advisory_xact_lock(hashtextextended(
          ${`release_publish:${target.gameId}:${target.platform}`}, 0))
      `;
      const [release] = await tx<
        {
          channel: ReleaseChannel;
          version: string;
          manifestSeq: string;
          sha256: string;
          verifiedAt: Date | null;
          failure: BuildFailure | null;
          publishedAt: Date | null;
          latestSeq: string | null;
          versionTaken: boolean;
        }[]
      >`
        SELECT channel, version, manifest_seq::text AS "manifestSeq", sha256,
               hash_verified_at AS "verifiedAt", hash_failure AS failure,
               published_at AS "publishedAt",
               (SELECT max(manifest_seq)::text FROM releases later
                WHERE later.game_id = r.game_id AND later.platform = r.platform
                  AND later.channel = r.channel AND later.manifest_seq > r.manifest_seq
                  AND later.published_at IS NOT NULL) AS "latestSeq",
               EXISTS (SELECT FROM releases other
                       WHERE other.game_id = r.game_id AND other.platform = r.platform
                         AND split_part(other.version, '+', 1) = split_part(r.version, '+', 1)
                         AND other.sha256 <> r.sha256
                         AND other.published_at IS NOT NULL) AS "versionTaken"
        FROM releases r WHERE id = ${input.releaseId}
      `;
      if (!release) return refuse({ status: 'not_found' });
      if (release.publishedAt) {
        return refuse({ status: 'published', at: release.publishedAt, repeated: true });
      }
      if (!release.verifiedAt) {
        return refuse({ status: 'not_verified', failure: release.failure });
      }
      if (release.latestSeq) {
        return refuse({ status: 'superseded', latestSeq: Number(release.latestSeq) });
      }
      if (release.versionTaken) return refuse({ status: 'version_taken' });
      // The worker's clock may be ahead of this one, and nothing is published before it is verified.
      const at = new Date(Math.max(input.now.getTime(), release.verifiedAt.getTime()));
      await tx`UPDATE releases SET published_at = ${at} WHERE id = ${input.releaseId}`;
      return {
        before: { publishedAt: null },
        after: {
          publishedAt: at.toISOString(),
          channel: release.channel,
          version: release.version,
          manifestSeq: Number(release.manifestSeq),
          sha256: release.sha256,
        },
        result: { status: 'published', at, repeated: false },
      };
    },
  );
}

/**
 * Whose licences follow a channel (plan 8.2, 9.11). `early` is for proven sellers who ask for early
 * builds, and nobody can ask for them before M4.14.
 */
const FOLLOWERS: Record<ReleaseChannel, readonly LicenceKind[]> = {
  stable: ['purchase', 'creator', 'playtest', 'review'],
  playtest: ['playtest'],
  early: [],
};

/** Whether a licence of this kind gets the releases of a channel. */
export const mayFollow = (kind: LicenceKind, channel: ReleaseChannel): boolean =>
  FOLLOWERS[channel].includes(kind);

/** What the players of a channel get now. */
export type CurrentRelease = Pick<
  StoredRelease,
  'id' | 'version' | 'sha256' | 'objectKey' | 'manifest' | 'signature' | 'keyId'
> & { sizeBytes: number };

/**
 * The last release that was published for a game, platform and channel, or null before the first.
 * That one is always the newest there: `publishRelease` never puts out one behind it.
 */
export async function currentRelease(
  sql: postgres.Sql | postgres.TransactionSql,
  target: { game: string; platform: ReleasePlatform; channel: ReleaseChannel },
): Promise<CurrentRelease | null> {
  const [release] = await sql<(Omit<CurrentRelease, 'sizeBytes'> & { sizeBytes: string })[]>`
    SELECT r.id, r.version, r.sha256, r.size_bytes::text AS "sizeBytes",
           r.object_key AS "objectKey", r.manifest, r.signature, r.key_id AS "keyId"
    FROM releases r JOIN games g ON g.id = r.game_id
    WHERE g.slug = ${target.game} AND r.platform = ${target.platform}
      AND r.channel = ${target.channel} AND r.published_at IS NOT NULL
    ORDER BY r.manifest_seq DESC
    LIMIT 1
  `;
  return release ? { ...release, sizeBytes: Number(release.sizeBytes) } : null;
}
