import { createHash, createPrivateKey } from 'node:crypto';

import { SigningKey, signingKeyId } from '@sp/domain';
import { buildManifest, buildObjectKey, signManifest, type NewManifest } from '@sp/domain/game';

import { e2eState, withAdmin } from './db';

/** A release as a check needs it: what is not named is as most releases have it. */
export interface MadeRelease extends Partial<NewManifest> {
  game: 'horror' | 'cozy' | 'szr';
  version: string;
  manifestSeq: number;
  /** The release key that signed it. */
  signedBy?: 'current' | 'former';
  /** What the check of the stored file found. */
  file?: 'checked' | 'unchecked' | 'missing' | 'different';
  /** The day players got it. */
  published?: string;
}

/** Every build is a file of its own, unless it says which. */
const fileOf = ({ game, platform = 'windows', version }: MadeRelease): string =>
  createHash('sha256').update(`${game} ${version} for ${platform}`).digest('hex');
/** A year in which this code will be old, so that a manifest is good on whatever day this runs. */
const FAR_OFF = new Date('2035-03-19T12:00:00Z');
const REGISTERED = new Date('2025-09-01T12:00:00Z');

/** Registers releases as `release-cli` and the worker would, signed with the server's keys. */
export async function addReleases(releases: readonly MadeRelease[]): Promise<void> {
  const keys = e2eState().releaseKeys;
  await withAdmin(async (sql) => {
    for (const release of releases) {
      const manifest: NewManifest = {
        platform: 'windows',
        channel: 'stable',
        required: false,
        minSupported: release.version,
        size: 1_840_000_000,
        notes: 'Smoother loading, and the lift no longer sticks.',
        sha256: fileOf(release),
        issuedAt: REGISTERED,
        expiresAt: FAR_OFF,
        ...release,
      };
      const { game, platform, channel, version, manifestSeq } = manifest;
      const key = createPrivateKey(keys[release.signedBy ?? 'current']);
      const signed = signManifest(
        buildManifest(manifest),
        new SigningKey(signingKeyId('release', key), key),
      );
      const [row] = await sql<{ id: string }[]>`
        INSERT INTO releases (game_id, platform, channel, version, manifest_seq, required,
                              min_supported, size_bytes, sha256, object_key, manifest, signature,
                              key_id, created_at)
        SELECT id, ${platform}, ${channel}, ${version}, ${manifestSeq}, ${manifest.required},
               ${manifest.minSupported}, ${manifest.size}, ${manifest.sha256},
               ${buildObjectKey(manifest, 'zip')}, ${Buffer.from(signed.payload_b64, 'base64')},
               ${Buffer.from(signed.sig_b64, 'base64')}, ${signed.key_id}, ${manifest.issuedAt}
        FROM games WHERE slug = ${game} RETURNING id
      `;
      const id = row?.id ?? '';
      const { file = 'checked', published } = release;
      if (file === 'checked') {
        await sql`UPDATE releases SET hash_verified_at = created_at WHERE id = ${id}`;
      } else if (file !== 'unchecked') {
        await sql`
          UPDATE releases SET hash_failure = ${file}, hash_failed_at = created_at WHERE id = ${id}
        `;
      }
      if (published) {
        await sql`
          UPDATE releases SET published_at = ${new Date(`${published}T12:00:00Z`)} WHERE id = ${id}
        `;
      }
    }
  });
}

/** Leaves no release behind: every other check starts without any. */
export const removeReleases = () => withAdmin((sql) => sql`DELETE FROM releases`);

const OTHER = 'cd'.repeat(32);
const [FIRST, SECOND] = [new Date('2025-09-08T12:00:00Z'), new Date('2025-09-15T12:00:00Z')];

/** One release in each state that the console's page shows differently, with days that stay. */
export const releasesInEveryState: readonly MadeRelease[] = [
  // The horror game on Windows: a build that everyone has to have, whose year is over.
  { game: 'horror', version: '1.0.0', manifestSeq: 1, published: '2025-09-02' },
  {
    game: 'horror',
    version: '1.1.0',
    manifestSeq: 2,
    sha256: OTHER,
    required: true,
    issuedAt: FIRST,
    expiresAt: new Date('2025-10-08T12:00:00Z'),
    published: '2025-09-09',
  },
  // The cozy game on a Mac: files that are not there, not the right one, and not read yet.
  ...(['missing', 'different', 'unchecked'] as const).map((file, i): MadeRelease => ({
    game: 'cozy',
    platform: 'macos',
    channel: 'playtest',
    version: `0.9.${i}`,
    manifestSeq: i + 1,
    issuedAt: FIRST,
    file,
  })),
  // The racing game: a build that a later one passed, one from a former key, and one too late.
  { game: 'szr', version: '0.3.0', manifestSeq: 1, channel: 'early', issuedAt: FIRST },
  {
    game: 'szr',
    version: '0.4.0',
    manifestSeq: 2,
    channel: 'early',
    issuedAt: FIRST,
    published: '2025-09-09',
  },
  {
    game: 'szr',
    platform: 'macos',
    version: '0.4.0',
    manifestSeq: 1,
    issuedAt: SECOND,
    signedBy: 'former',
  },
  {
    game: 'szr',
    platform: 'macos',
    version: '0.4.0',
    manifestSeq: 2,
    issuedAt: SECOND,
    expiresAt: new Date('2025-10-15T12:00:00Z'),
  },
  // The cozy game on Windows: what players have, the same version once more, and the next one.
  {
    ...{ game: 'cozy', version: '1.3.0', manifestSeq: 1 },
    minSupported: '1.2.0',
    published: '2025-09-02',
  },
  {
    game: 'cozy',
    version: '1.3.0+2',
    manifestSeq: 2,
    sha256: OTHER,
    issuedAt: SECOND,
  },
  {
    game: 'cozy',
    version: '1.4.0',
    manifestSeq: 3,
    // Its dialog shows this.
    sha256: 'ab'.repeat(32),
    minSupported: '1.2.0',
    issuedAt: SECOND,
    notes:
      'New: a bakery on the pier.\n\nFixed: the lanterns light up again after a storm, and the ferry waits for you.',
  },
];
