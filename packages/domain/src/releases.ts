import { createHash } from 'node:crypto';

import {
  Channel,
  KeyId,
  nullable,
  Sha256,
  SignedManifest,
  Timestamp,
  Uuid,
  Version,
  type Platform,
  type ReleaseManifest,
} from '@sp/api-contract';
import { SIGNING_PUBLIC_KEYS } from '@sp/config';
import { Type, type Static, type TSchema } from 'typebox';
import { Value } from 'typebox/value';

import { verifyManifest, type ReleaseTarget } from './manifests';
import { readPublicKeys, TrustedKeys, type ListedKey } from './signing-keys';

/**
 * How a build becomes a release (plan 8.4): where its file is stored, and what `release-cli` and the
 * console say to each other when it is registered.
 */

/** The files a player can open on each system. */
const BUILD_TYPES: Record<Platform, readonly string[]> = {
  windows: ['zip', 'exe', 'msi'],
  macos: ['dmg', 'pkg', 'zip'],
};

/** The build's type, from the name of its file; null for one the platform's players cannot open. */
export function buildType(platform: Platform, fileName: string): string | null {
  const type = /\.([a-z0-9]+)$/i.exec(fileName)?.[1]?.toLowerCase();
  return type && BUILD_TYPES[platform].includes(type) ? type : null;
}

export const buildTypes = (platform: Platform): readonly string[] => BUILD_TYPES[platform];

type Build = Pick<ReleaseManifest, 'game' | 'platform' | 'version' | 'sha256'>;

/**
 * Where a build is stored in the `builds` bucket. The hash is part of the key, so two different
 * files never have the same one: a stored build is never replaced, a second channel or a rollback
 * finds the file that is already there, and nothing has to say which file a manifest means. The
 * last part is the name the player's download gets.
 */
export function buildObjectKey(build: Build, type: string): string {
  // `+` is fine in a version, but not in every object key.
  const version = build.version.replaceAll('+', '_');
  const name = `${build.game}-${version}-${build.platform}.${type}`;
  return `builds/${build.game}/${build.platform}/${build.sha256}/${name}`;
}

/** Whether a manifest's build can be stored under this key. */
export function isBuildObjectKey(build: Build, key: string): boolean {
  const type = buildType(build.platform, key);
  return type !== null && buildObjectKey(build, type) === key;
}

/**
 * Where the signed manifest is kept beside the builds, so that a lost database could be filled
 * again. Two founders who sign the same sequence at once write two files.
 */
export function manifestObjectKey(manifest: ReleaseManifest, signed: SignedManifest): string {
  const { game, platform, channel, manifest_seq: seq } = manifest;
  const hash = createHash('sha256').update(signed.payload_b64).digest('hex').slice(0, 12);
  return `manifests/${game}/${platform}/${channel}/${seq}-${hash}.json`;
}

const ObjectKey = Type.String({ minLength: 1, maxLength: 1024 });

/** What `release-cli` sends to register a release: `POST /console/api/releases`. */
const ReleaseRegistration = Type.Object({
  signed: SignedManifest,
  /** Where the build is (`buildObjectKey`). */
  objectKey: ObjectKey,
});
export type ReleaseRegistration = Static<typeof ReleaseRegistration>;

/** The answer: the release's ID, and whether it had been registered before. */
const RegisteredRelease = Type.Object({ id: Uuid, repeated: Type.Boolean() });
export type RegisteredRelease = Static<typeof RegisteredRelease>;

/** A release as the console lists it for `release-cli`. */
const ListedRelease = Type.Object({
  channel: Channel,
  version: Version,
  manifestSeq: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  sha256: Sha256,
  objectKey: ObjectKey,
  /** When the stored file was found to be the one the manifest names. */
  verifiedAt: nullable(Timestamp),
  /** What the last check found instead: no file, or another one. */
  failure: nullable(Type.Union([Type.Literal('missing'), Type.Literal('different')])),
  publishedAt: nullable(Timestamp),
  signed: SignedManifest,
});
export type ListedRelease = Static<typeof ListedRelease>;

/** `GET /console/api/releases?game=&platform=`: what there is, before another one is signed. */
const ReleaseListing = Type.Object({
  /** The release keys the console takes a signature by. */
  keyIds: Type.Array(KeyId),
  /** The highest sequence first, of every channel. Each channel's newest is always there. */
  releases: Type.Array(ListedRelease),
});
export type ReleaseListing = Static<typeof ReleaseListing>;

/** Reads one side of that conversation as the other sent it; null for anything else. */
const reader =
  <Schema extends TSchema>(schema: Schema) =>
  (value: unknown): Static<Schema> | null =>
    Value.Check(schema, value) ? value : null;

export const readReleaseRegistration = reader(ReleaseRegistration);
export const readRegisteredRelease = reader(RegisteredRelease);
export const readReleaseListing = reader(ReleaseListing);

/** The company's release keys, by what they are good for. */
export interface ReleaseKeys {
  /** The ID of the key that signs now; null before the key ceremony. */
  current: string | null;
  /** What a new manifest may be signed with: the current and the next key, which the games have. */
  signing: TrustedKeys;
  /** What an older manifest was signed with: the former ones as well. */
  known: TrustedKeys;
}

export function loadReleaseKeys(list: unknown = SIGNING_PUBLIC_KEYS): ReleaseKeys {
  const { release } = readPublicKeys(list);
  const inGames = (key: ListedKey) => key.slot !== 'former';
  return {
    current: release.find((key) => key.slot === 'current')?.kid ?? null,
    signing: new TrustedKeys(release.filter(inGames)),
    known: new TrustedKeys(release),
  };
}

/** A release as the database has it: the bytes that were signed, and what its row says of them. */
export interface StoredManifest extends ReleaseTarget {
  version: string;
  manifestSeq: number;
  required: boolean;
  sha256: string;
  objectKey: string;
  manifest: Buffer;
  signature: Buffer;
  keyId: string;
}

/**
 * Why a stored release may not go out: its manifest's time is over, the key that signed it is a
 * former one, or none of our keys signed what its row says.
 */
export type ReleaseProblem = 'expired' | 'former_key' | 'not_ours';

/**
 * Whether the games would take a stored release now (plan 8.4). The file in the bucket was compared
 * with the row, so the row has to say the same as the manifest that the games will check. The
 * manifest is null when it cannot be believed.
 */
export function checkStoredManifest(
  stored: StoredManifest,
  keys: ReleaseKeys,
  now: Date,
): { manifest: ReleaseManifest | null; problem: ReleaseProblem | null } {
  const signed: SignedManifest = {
    payload_b64: stored.manifest.toString('base64'),
    sig_b64: stored.signature.toString('base64'),
    key_id: stored.keyId,
  };
  const verdict = verifyManifest(signed, keys.known);
  if (!verdict.ok) return { manifest: null, problem: 'not_ours' };
  const { manifest } = verdict;
  if (
    manifest.game !== stored.game ||
    manifest.platform !== stored.platform ||
    manifest.channel !== stored.channel ||
    manifest.version !== stored.version ||
    manifest.manifest_seq !== stored.manifestSeq ||
    manifest.required !== stored.required ||
    manifest.sha256 !== stored.sha256 ||
    !isBuildObjectKey(manifest, stored.objectKey)
  ) {
    return { manifest: null, problem: 'not_ours' };
  }
  if (!keys.signing.has(stored.keyId)) return { manifest, problem: 'former_key' };
  if (Date.parse(manifest.expires_at) <= now.getTime()) return { manifest, problem: 'expired' };
  return { manifest, problem: null };
}
