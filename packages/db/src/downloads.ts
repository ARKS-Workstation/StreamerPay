import { basename } from 'node:path';

import { DOWNLOAD_URL_MINUTES, DOWNLOADS_PER_LICENCE } from '@sp/config';
import type postgres from 'postgres';

import type { LicenceKind } from './licences';
import { followsChannel } from './perks';
import { currentRelease, type ReleaseChannel, type ReleasePlatform } from './releases';

/**
 * Downloads (plan 6.5). The update prompt in the games and the library on the website both ask
 * `giveDownload`, so one licence is held to the same rules, and the same limit, in both places.
 */

/** Where the builds are: the `builds` bucket, an `ObjectStorage` of `@sp/integrations`. */
export interface BuildStore {
  /** Signs a URL that gives one file from `from` on. No network. */
  presignGet(
    key: string,
    options: { from: Date; expiresInSeconds: number; downloadName: string; version?: string },
  ): Promise<string>;
}

export interface WantedDownload {
  entitlementId: string;
  /** Whose licence it has to be, where a person asks and not the holder of a licence token. */
  userId?: string;
  platform: ReleasePlatform;
  channel: ReleaseChannel;
  /** The version a game read in the manifest. Left out, whatever is current will do. */
  version?: string;
}

/** One build, and where to get it. */
export interface Download {
  /** Works for anybody until `expiresAt`: it goes to the player, and into no log. */
  url: string;
  expiresAt: Date;
  fileName: string;
  version: string;
  sizeBytes: number;
  sha256: string;
}

export type DownloadResult =
  | { status: 'given'; download: Download }
  /** This person has no such licence. */
  | { status: 'no_licence' }
  /** Refunded, lost to a dispute, or withdrawn. */
  | { status: 'ended' }
  /** On hold: its payment is disputed, or a founder paused it. */
  | { status: 'suspended' }
  /** A licence of this kind does not get this channel. */
  | { status: 'wrong_kind' }
  /**
   * Nothing is published there, or its file is not the one that was checked, or another version has
   * taken the place of the one asked for.
   */
  | { status: 'no_release' }
  | { status: 'rate_limited'; retryAfterSeconds: number };

/**
 * Gives a licence the current build of a channel: a URL that works for DOWNLOAD_URL_MINUTES, and
 * its row in the download log. `builds` is null on a service that has no key for the bucket.
 *
 * The transaction holds the licence. A refund at the same moment is either seen here, or finds this
 * download in the log. Two downloads at once wait for each other, so both cannot be the last one
 * that the limit allows.
 */
export async function giveDownload(
  tx: postgres.TransactionSql,
  builds: BuildStore | null,
  wanted: WantedDownload,
  now: Date = new Date(),
): Promise<DownloadResult> {
  const { entitlementId, userId, platform, channel, version } = wanted;
  const [licence] = await tx<
    { status: 'active' | 'suspended' | 'revoked'; kind: LicenceKind; game: string }[]
  >`
    SELECT e.status, e.kind, g.slug AS game
    FROM entitlements e JOIN games g ON g.id = e.game_id
    WHERE e.id = ${entitlementId} ${userId === undefined ? tx`` : tx`AND e.user_id = ${userId}`}
    FOR NO KEY UPDATE OF e
  `;
  if (!licence) return { status: 'no_licence' };
  if (licence.status === 'revoked') return { status: 'ended' };
  if (licence.status === 'suspended') return { status: 'suspended' };
  if (!(await followsChannel(tx, { entitlementId, kind: licence.kind }, channel))) {
    return { status: 'wrong_kind' };
  }

  const release = await currentRelease(tx, { game: licence.game, platform, channel });
  if (!release || (version !== undefined && version !== release.version)) {
    return { status: 'no_release' };
  }
  const retryAfterSeconds = await secondsToWait(tx, entitlementId, now);
  if (retryAfterSeconds > 0) return { status: 'rate_limited', retryAfterSeconds };

  if (!builds) throw new Error('a build was asked for, and BUILDS_ACCESS_KEY_ID is not set');
  const fileName = basename(release.objectKey);
  const from = new Date(Math.floor(now.getTime() / 1000) * 1000);
  const expiresInSeconds = DOWNLOAD_URL_MINUTES * 60;
  const url = await builds.presignGet(release.objectKey, {
    from,
    expiresInSeconds,
    downloadName: fileName,
    // The very file that was checked, whatever is put in its place later.
    ...(release.fileVersion ? { version: release.fileVersion } : {}),
  });
  await tx`
    INSERT INTO downloads (entitlement_id, release_id, created_at)
    VALUES (${entitlementId}, ${release.id}, ${now})
  `;
  const { sizeBytes, sha256 } = release;
  return {
    status: 'given',
    download: {
      url,
      expiresAt: new Date(from.getTime() + expiresInSeconds * 1000),
      fileName,
      version: release.version,
      sizeBytes,
      sha256,
    },
  };
}

/** Until the licence may start another download: 0 when it may now. */
async function secondsToWait(
  tx: postgres.TransactionSql,
  entitlementId: string,
  now: Date,
): Promise<number> {
  const { limit, windowSeconds } = DOWNLOADS_PER_LICENCE;
  // The oldest of the last `limit` downloads: the next one may start when it leaves the window.
  const [oldest] = await tx<{ created_at: Date }[]>`
    SELECT created_at FROM downloads WHERE entitlement_id = ${entitlementId}
    ORDER BY created_at DESC OFFSET ${limit - 1} LIMIT 1
  `;
  if (!oldest) return 0;
  return Math.max(
    0,
    Math.ceil((oldest.created_at.getTime() - now.getTime()) / 1000) + windowSeconds,
  );
}
