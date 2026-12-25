import { DOWNLOAD_URL_MINUTES } from '@sp/config';
import { Type, type Static } from 'typebox';

import { Channel, described, GameId, KeyId, Platform, Sha256, Timestamp, Version } from './schema';

/** Signed releases and downloads (plan 6.5, 8.4). */

/** The bytes of a build: a JSON integer, never above what a double holds exactly. */
const Size = Type.Integer({
  minimum: 1,
  maximum: Number.MAX_SAFE_INTEGER,
  format: 'int64',
  description: 'Bytes. Use a 64-bit integer: builds are larger than 2 GB.',
});

export const ReleaseManifest = Type.Object(
  {
    game: GameId,
    platform: Platform,
    channel: Channel,
    version: described(Version, 'The version this release installs.'),
    required: Type.Boolean({
      description: 'Whether every player should update now, rather than when they like.',
    }),
    min_supported: described(
      Version,
      'The oldest version still supported. An older one asks the player to download this release ' +
        'to keep playing.',
    ),
    size: Size,
    notes: Type.String({
      maxLength: 10_000,
      description: "What is new, as plain text for the player. Line breaks are '\\n'.",
    }),
    sha256: described(Sha256, 'The hash of the downloaded file.'),
    issued_at: Timestamp,
    expires_at: described(
      Timestamp,
      'After this moment the manifest is refused, so an old one cannot be replayed for ever.',
    ),
    manifest_seq: Type.Integer({
      minimum: 1,
      maximum: Number.MAX_SAFE_INTEGER,
      format: 'int64',
      description:
        'Only goes up, for each game, platform and channel. Keep the highest one accepted, and ' +
        'refuse a manifest with a lower one. A rollback is a new manifest with a higher sequence ' +
        'that points at the older build.',
    }),
  },
  {
    title: 'ReleaseManifest',
    description:
      "What a signed manifest's payload holds, once decoded. New fields may be added; ignore those " +
      'you do not know.',
  },
);
export type ReleaseManifest = Static<typeof ReleaseManifest>;

/** Standard base64 with padding, which .NET, OpenSSL and Godot all read without help. */
const Base64 = (description: string, options: Record<string, unknown> = {}) =>
  Type.String({
    pattern: '^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$',
    minLength: 4,
    description,
    contentEncoding: 'base64',
    ...options,
  });

export const SignedManifest = Type.Object(
  {
    payload_b64: Base64(
      'The manifest: UTF-8 JSON (`ReleaseManifest`) in standard base64. Decode it once and check ' +
        'the signature over exactly those bytes, before reading them as JSON.',
      { maxLength: 65_536, contentMediaType: 'application/json' },
    ),
    sig_b64: Base64(
      'The signature over the decoded payload: RSASSA-PKCS1-v1_5 with SHA-256, in standard base64.',
      { maxLength: 2048 },
    ),
    key_id: described(KeyId, 'The release public key that checks the signature.'),
  },
  {
    title: 'SignedManifest',
    description: [
      'A release manifest and its signature. The game accepts it only if all of this holds, and ' +
        'otherwise keeps the version it runs:',
      '',
      '1. `key_id` names a release public key the SDK ships with.',
      '2. The signature is right for the exact bytes of the payload.',
      '3. `game`, `platform` and `channel` are the ones it asked for.',
      '4. `expires_at` is in the future.',
      '5. `manifest_seq` is not below the last one it accepted.',
    ].join('\n'),
  },
);
export type SignedManifest = Static<typeof SignedManifest>;

export const DownloadRequest = Type.Object(
  {
    platform: Platform,
    channel: Channel,
    version: described(Version, "The version to download, from the manifest's `version`."),
  },
  { title: 'DownloadRequest' },
);
export type DownloadRequest = Static<typeof DownloadRequest>;

export const DownloadResponse = Type.Object(
  {
    url: Type.String({
      format: 'uri',
      description:
        "Open it in the player's browser, if its scheme is that of the API's own address: `https`. " +
        'An address of another kind could start a program on the device. It works for ' +
        `${DOWNLOAD_URL_MINUTES} minutes. A download that has started keeps going after that, but ` +
        'resuming it needs a new URL.',
    }),
    expires_at: Timestamp,
    file_name: Type.String({ minLength: 1, maxLength: 255 }),
    size: Size,
    sha256: Sha256,
  },
  { title: 'DownloadResponse' },
);
export type DownloadResponse = Static<typeof DownloadResponse>;
