import { terms } from '@sp/config';
import type postgres from 'postgres';

import { withAudit, writeAudit } from './audit';
import type { LicenceKind } from './licences';
import type { BuildFailure, FileProblem } from './release-checks';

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

type Sql = postgres.Sql | postgres.TransactionSql;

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
  /** What is wrong with its file since it was verified, if anything is. */
  fileProblem: FileProblem | null;
  /** The version of its file that was checked, in a bucket that keeps versions. */
  fileVersion: string | null;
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
           file_problem AS "fileProblem", file_version AS "fileVersion",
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

/** What the players of a channel have, in short. */
export interface LiveRelease {
  id: string;
  version: string;
  manifestSeq: number;
  required: boolean;
  /** The oldest version that may go on playing, where this one is not required. */
  minSupported: string;
}

/** A build that players know: of which game, for which system, and what it is called. */
export interface KnownBuild {
  title: string;
  platform: ReleasePlatform;
  version: string;
}

/** A release for the console (plan 14.2): of which game, and where it stands in its channel. */
export interface ConsoleRelease extends StoredRelease {
  /** The game's slug and name. */
  game: string;
  title: string;
  platform: ReleasePlatform;
  required: boolean;
  registeredAt: Date;
  /** What players of its channel have now: this one, a later one or an earlier one. */
  live: LiveRelease | null;
  /** Players have another build under this version, on any channel. */
  versionTaken: boolean;
  /** The number of a later release of its channel that has another build under this version. */
  mendedBy: number | null;
  /** What else this very file is to players: another version, or a build for something else. */
  sameFile: KnownBuild | null;
}

type ConsoleRow = Omit<ConsoleRelease, 'manifestSeq' | 'live' | 'mendedBy' | 'sameFile'> & {
  manifestSeq: string;
  liveId: string | null;
  liveVersion: string;
  liveSeq: string;
  liveRequired: boolean;
  liveMinSupported: string;
  mendedBy: string | null;
  sameTitle: string | null;
  samePlatform: ReleasePlatform;
  sameVersion: string;
};

/** The releases that `which` picks from `releases r`, their games `g` and what is `live`. */
async function consoleReleases(
  sql: Sql,
  which: postgres.PendingQuery<postgres.Row[]>,
): Promise<ConsoleRelease[]> {
  const rows = await sql<ConsoleRow[]>`
    SELECT r.id, g.slug AS game, g.title, r.platform, r.channel, r.version,
           r.manifest_seq::text AS "manifestSeq", r.required, r.sha256,
           r.object_key AS "objectKey", r.manifest, r.signature, r.key_id AS "keyId", r.created_at AS "registeredAt",
           r.hash_verified_at AS "verifiedAt", r.hash_failure AS failure,
           r.file_problem AS "fileProblem", r.file_version AS "fileVersion",
           r.published_at AS "publishedAt",
           live.id AS "liveId", live.version AS "liveVersion",
           live.manifest_seq::text AS "liveSeq", live.required AS "liveRequired",
           live.min_supported AS "liveMinSupported",
           EXISTS (SELECT FROM releases other
                   WHERE other.game_id = r.game_id AND other.platform = r.platform
                     AND split_part(other.version, '+', 1) = split_part(r.version, '+', 1)
                     AND other.sha256 <> r.sha256
                     AND other.published_at IS NOT NULL) AS "versionTaken",
           (SELECT max(later.manifest_seq)::text FROM releases later
            WHERE later.game_id = r.game_id AND later.platform = r.platform
              AND later.channel = r.channel AND later.manifest_seq > r.manifest_seq
              AND split_part(later.version, '+', 1) = split_part(r.version, '+', 1)
              AND later.sha256 <> r.sha256) AS "mendedBy",
           same.title AS "sameTitle", same.platform AS "samePlatform", same.version AS "sameVersion"
    FROM releases r
    JOIN games g ON g.id = r.game_id
    LEFT JOIN LATERAL (
      SELECT p.id, p.version, p.manifest_seq, p.required, p.min_supported FROM releases p
      WHERE p.game_id = r.game_id AND p.platform = r.platform AND p.channel = r.channel
        AND p.published_at IS NOT NULL
      ORDER BY p.manifest_seq DESC
      LIMIT 1
    ) live ON true
    LEFT JOIN LATERAL (
      SELECT known.title, p.platform, p.version FROM releases p JOIN games known ON known.id = p.game_id
      WHERE p.sha256 = r.sha256 AND p.published_at IS NOT NULL
        AND (p.game_id <> r.game_id OR p.platform <> r.platform
             OR split_part(p.version, '+', 1) <> split_part(r.version, '+', 1))
      ORDER BY p.published_at DESC, p.id DESC
      LIMIT 1
    ) same ON true
    ${which}
  `;
  return rows.map(
    ({
      liveId,
      liveVersion,
      liveSeq,
      liveRequired,
      liveMinSupported,
      sameTitle,
      samePlatform,
      sameVersion: sameVersionText,
      manifestSeq,
      mendedBy,
      ...release
    }): ConsoleRelease => ({
      ...release,
      manifestSeq: Number(manifestSeq),
      live: liveId
        ? {
            id: liveId,
            version: liveVersion,
            manifestSeq: Number(liveSeq),
            required: liveRequired,
            minSupported: liveMinSupported,
          }
        : null,
      mendedBy: mendedBy === null ? null : Number(mendedBy),
      sameFile:
        sameTitle === null
          ? null
          : { title: sameTitle, platform: samePlatform, version: sameVersionText },
    }),
  );
}

/** One release, or null when there is none by this ID. */
export async function findRelease(sql: Sql, id: string): Promise<ConsoleRelease | null> {
  const [release] = await consoleReleases(sql, sql`WHERE r.id = ${id}`);
  return release ?? null;
}

/** Releases as they were registered, the newest first; `before` (one's ID) goes further back. */
export function registeredReleases(
  sql: Sql,
  { limit, before = null }: { limit: number; before?: string | null },
): Promise<ConsoleRelease[]> {
  return consoleReleases(
    sql,
    sql`WHERE ${before}::uuid IS NULL OR r.id < ${before}::uuid ORDER BY r.id DESC LIMIT ${limit}`,
  );
}

/** How many earlier versions a founder is offered to go back to. */
const EARLIER_VERSIONS = 20;

/** A version that players had before the one they have now. */
export interface EarlierRelease {
  version: string;
  /** The keys that signed this build so far. It trusts the ones there were when it was made. */
  keyIds: string[];
}

/**
 * What players have now: one release for each game, platform and channel that has any, in the order
 * of the terms. `earlier` holds what they had before it, the last one first.
 */
export async function liveReleases(
  sql: Sql,
): Promise<(ConsoleRelease & { earlier: EarlierRelease[] })[]> {
  const releases = await consoleReleases(
    sql,
    sql`
      WHERE r.id = live.id
      ORDER BY array_position(${terms.games.map(({ slug }) => slug)}::text[], g.slug), g.slug,
               r.platform DESC, array_position(ARRAY['stable', 'playtest', 'early'], r.channel)
    `,
  );
  // The same file under another version is one to go back to: it may have been the wrong label.
  const had = await sql<({ id: string } & EarlierRelease)[]>`
    SELECT live.id, had.version,
           (SELECT array_agg(DISTINCT signed.key_id) FROM releases signed
            WHERE signed.game_id = live.game_id AND signed.platform = live.platform
              AND signed.sha256 = ANY (array_agg(had.sha256))) AS "keyIds"
    FROM releases live
    JOIN releases had
      ON had.game_id = live.game_id AND had.platform = live.platform
      AND had.channel = live.channel
      AND (had.sha256, had.version) IS DISTINCT FROM (live.sha256, live.version)
      AND had.published_at IS NOT NULL
    WHERE live.id = ANY (${releases.map(({ id }) => id)}::uuid[])
    GROUP BY live.id, had.version
    ORDER BY live.id, max(had.manifest_seq) DESC
  `;
  return releases.map((release) => ({
    ...release,
    earlier: had
      .filter(({ id }) => id === release.id)
      .slice(0, EARLIER_VERSIONS)
      .map(({ version, keyIds }) => ({ version, keyIds })),
  }));
}

export type PublishResult =
  | { status: 'published'; at: Date; repeated: boolean }
  | { status: 'not_found' }
  /** Nobody has seen yet that the stored file is the one the manifest names, or it is not. */
  | { status: 'not_verified'; failure: BuildFailure | null }
  /** Players already have a release with a higher sequence, and a game never goes back by itself. */
  | { status: 'superseded'; latestSeq: number }
  /** Players already have another build under this version. */
  | { status: 'version_taken' }
  /** A later release of the channel has another build under this version: this one was mended. */
  | { status: 'mended'; mendedBy: number }
  /** Players have something else by now than the founder was told they would lose. */
  | { status: 'replaces_another' };

/**
 * Publishes a release: from now on it is what players of its channel get. Only after its stored file
 * was found to be the one its manifest names (plan 8.4, AT-34), which the table itself also insists
 * on. Whoever calls this has checked that the manifest is still good. Publishing it again changes
 * nothing.
 */
export async function publishRelease(
  sql: postgres.Sql,
  input: {
    releaseId: string;
    founderId: string;
    reason: string;
    now: Date;
    /** The release that the founder was shown it would replace, null for none. Unset, any. */
    replaces?: string | null;
  },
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
      const [target] = await tx<{ gameId: string; platform: string; channel: string }[]>`
        SELECT game_id AS "gameId", platform, channel FROM releases WHERE id = ${input.releaseId}
      `;
      if (!target) return refuse({ status: 'not_found' });
      // One at a time for a game and platform: a version means one build on every channel. And none
      // is registered on this channel meanwhile (`registerRelease`), which could be a mended one.
      await tx`
        SELECT pg_advisory_xact_lock(hashtextextended(
          ${`release_publish:${target.gameId}:${target.platform}`}, 0))
      `;
      await tx`
        SELECT pg_advisory_xact_lock(hashtextextended(
          ${`release:${target.gameId}:${target.platform}:${target.channel}`}, 0))
      `;
      const release = await findRelease(tx, input.releaseId);
      if (!release) return refuse({ status: 'not_found' });
      const { live } = release;
      if (release.publishedAt) {
        return refuse({ status: 'published', at: release.publishedAt, repeated: true });
      }
      if (!release.verifiedAt) {
        return refuse({ status: 'not_verified', failure: release.failure });
      }
      if (live && live.manifestSeq > release.manifestSeq) {
        return refuse({ status: 'superseded', latestSeq: live.manifestSeq });
      }
      if (release.versionTaken) return refuse({ status: 'version_taken' });
      if (release.mendedBy !== null)
        return refuse({ status: 'mended', mendedBy: release.mendedBy });
      if (input.replaces !== undefined && input.replaces !== (live?.id ?? null)) {
        return refuse({ status: 'replaces_another' });
      }
      // The worker's clock may be ahead of this one, and nothing is published before it is verified.
      const at = new Date(Math.max(input.now.getTime(), release.verifiedAt.getTime()));
      await tx`UPDATE releases SET published_at = ${at} WHERE id = ${input.releaseId}`;
      const { game, platform, channel } = release;
      return {
        before: { publishedAt: null, players: live && describe(live) },
        after: {
          publishedAt: at.toISOString(),
          game,
          platform,
          channel,
          sha256: release.sha256,
          players: describe(release),
        },
        result: { status: 'published', at, repeated: false },
      };
    },
  );
}

/** What players have, for the audit log. */
const describe = ({
  version,
  manifestSeq,
  required,
}: Pick<LiveRelease, 'version' | 'manifestSeq' | 'required'>) => ({
  version,
  manifestSeq,
  required,
});

/**
 * Whose licences can follow a channel (plan 8.2, 9.11). `early` comes with the creator copy of a
 * proven seller who asked for early builds: `followsChannel` in `perks.ts` knows who did.
 */
const FOLLOWERS: Record<ReleaseChannel, readonly LicenceKind[]> = {
  stable: ['purchase', 'creator', 'playtest', 'review'],
  playtest: ['playtest'],
  early: ['creator'],
};

/** Whether a licence of this kind can get the releases of a channel. */
export const mayFollow = (kind: LicenceKind, channel: ReleaseChannel): boolean =>
  FOLLOWERS[channel].includes(kind);

/** What the players of a channel get now. */
export type CurrentRelease = Pick<
  StoredRelease,
  'id' | 'version' | 'sha256' | 'objectKey' | 'fileVersion' | 'manifest' | 'signature' | 'keyId'
> & { sizeBytes: number };

/**
 * The last release that was published for a game, platform and channel, or null before the first.
 * That one is always the newest there: `publishRelease` never puts out one behind it.
 *
 * Also null while the bucket has no file for it that was checked. Then nobody is told of this
 * release, and nobody gets the file: the games go on with the version they have.
 */
export async function currentRelease(
  sql: postgres.Sql | postgres.TransactionSql,
  target: { game: string; platform: ReleasePlatform; channel: ReleaseChannel },
): Promise<CurrentRelease | null> {
  const [found] = await sql<
    (Omit<CurrentRelease, 'sizeBytes'> & { sizeBytes: string; withheld: boolean })[]
  >`
    SELECT r.id, r.version, r.sha256, r.size_bytes::text AS "sizeBytes",
           r.object_key AS "objectKey", r.file_version AS "fileVersion", r.manifest, r.signature,
           r.key_id AS "keyId", r.file_problem IS NOT NULL AND r.file_version IS NULL AS withheld
    FROM releases r JOIN games g ON g.id = r.game_id
    WHERE g.slug = ${target.game} AND r.platform = ${target.platform}
      AND r.channel = ${target.channel} AND r.published_at IS NOT NULL
    ORDER BY r.manifest_seq DESC
    LIMIT 1
  `;
  if (!found || found.withheld) return null;
  const { withheld: _, ...release } = found;
  return { ...release, sizeBytes: Number(release.sizeBytes) };
}
