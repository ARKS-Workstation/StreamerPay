import { createHash } from 'node:crypto';
import { basename } from 'node:path';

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

/** The name a player's download gets. */
export const buildFileName = (objectKey: string): string => basename(objectKey);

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
  /** What a new manifest may be signed with: the current and the next key, which the games have. */
  signing: TrustedKeys;
  /** What an older manifest was signed with: the former ones as well. */
  known: TrustedKeys;
}

export function loadReleaseKeys(list: unknown = SIGNING_PUBLIC_KEYS): ReleaseKeys {
  const { release } = readPublicKeys(list);
  const inGames = (key: ListedKey) => key.slot !== 'former';
  return { signing: new TrustedKeys(release.filter(inGames)), known: new TrustedKeys(release) };
}
