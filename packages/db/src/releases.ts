import type postgres from 'postgres';

import { writeAudit } from './audit';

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
           hash_verified_at AS "verifiedAt", published_at AS "publishedAt"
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
