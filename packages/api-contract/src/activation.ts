import {
  DEVICE_CODE_POLL_SECONDS,
  LICENCE_REFRESH_AFTER_HOURS,
  LICENCE_TOKEN_DAYS,
  USER_CODE_ALPHABET,
  USER_CODE_LENGTH,
} from '@sp/config';
import { Type, type Static } from 'typebox';

import { described, GameId, InstallId, KeyId, LicenceKind, opaque, Platform, Uuid } from './schema';

/** Activation (RFC 8628 with JSON bodies) and licence tokens (plan 8.1 to 8.3; design Appendix B 6). */

export const UserCode = Type.String({
  title: 'UserCode',
  description:
    `The ${USER_CODE_LENGTH} letters the player types on the activation page: consonants only, so ` +
    'no letter looks like a digit and no code spells a word. Show them in two groups of four, ' +
    '`WDJB-MJHT`. The page ignores the hyphen and accepts small letters.',
  pattern: `^[${USER_CODE_ALPHABET}]{${USER_CODE_LENGTH}}$`,
});

export const DeviceCode = opaque(
  'DeviceCode',
  'The secret this game polls with. Never show it: the player types the user code.',
);

export const RefreshToken = opaque(
  'RefreshToken',
  'Exchanged for the next licence token, once. Keep it in protected storage.',
);

export const LicenceToken = Type.String({
  title: 'LicenceToken',
  description: [
    'A signed JWT. The game checks it itself, so it needs no connection to play:',
    '',
    '1. Read the header. `alg` must be `RS256`: refuse `none`, `HS256` and anything else. `typ` ' +
      'must be `licence+jwt`. `kid` must name a licence public key the SDK ships with.',
    '2. Check the signature (RSASSA-PKCS1-v1_5 with SHA-256) over the first two parts exactly as ' +
      'received, joined by the dot. Never decode and re-encode them first.',
    '3. Only then read the claims (`LicenceClaims`). `iss`, `aud`, `game` and `install_id` must be ' +
      'the ones this build expects, and `exp` must be in the future.',
  ].join('\n'),
  pattern: '^[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$',
  maxLength: 4096,
});

export const LicenceHeader = Type.Object(
  {
    alg: Type.Literal('RS256', { description: 'Always `RS256`. Refuse anything else.' }),
    typ: Type.Literal('licence+jwt', { description: 'Marks a licence token.' }),
    kid: described(KeyId, 'The licence public key that checks the signature.'),
  },
  { title: 'LicenceHeader', description: "The header of a licence token's JWT." },
);
export type LicenceHeader = Static<typeof LicenceHeader>;

export const LicenceClaims = Type.Object(
  {
    iss: Type.String({
      description:
        'Who issued the token: `streamerpay` for the live service, `streamerpay-staging` and the ' +
        'like for the others. A build accepts only the one it was made for.',
      pattern: '^streamerpay(-[a-z]+)?$',
    }),
    aud: Type.Literal('streamerpay-game', { description: 'Always `streamerpay-game`.' }),
    jti: described(Uuid, "The token's own ID, by which it can be revoked."),
    iat: Type.Integer({ minimum: 0, description: 'When it was issued, in Unix seconds.' }),
    exp: Type.Integer({
      minimum: 0,
      description: `When it stops working, in Unix seconds: ${LICENCE_TOKEN_DAYS} days after \`iat\`.`,
    }),
    entitlement_id: described(Uuid, 'The licence: one copy of one game on one account.'),
    game: GameId,
    kind: LicenceKind,
    install_id: described(InstallId, 'The install the token is for. It works on no other.'),
  },
  {
    title: 'LicenceClaims',
    description:
      "The claims of a licence token's JWT. New claims may be added; ignore those you do not know. " +
      'It holds nothing that names the player.',
  },
);
export type LicenceClaims = Static<typeof LicenceClaims>;

export const DeviceCodeRequest = Type.Object(
  {
    game: GameId,
    install_id: InstallId,
    platform: Platform,
    device_name: Type.String({
      minLength: 1,
      maxLength: 100,
      description:
        'The name the operating system gives this device, cut to 100 characters. The person ' +
        'approving sees it, so they can tell their own request from a stranger’s.',
    }),
  },
  { title: 'DeviceCodeRequest' },
);
export type DeviceCodeRequest = Static<typeof DeviceCodeRequest>;

export const EulaVersion = Type.String({
  title: 'EulaVersion',
  description: 'The version of a licence agreement (EULA), such as `1.2.0`.',
  pattern: '^[A-Za-z0-9_.-]{1,64}$',
});

export const Eula = Type.Object(
  {
    version: EulaVersion,
    url: Type.String({ format: 'uri', description: 'The page to read it on.' }),
  },
  { title: 'Eula', description: 'The licence agreement (EULA) in force. Every game has the same.' },
);
export type Eula = Static<typeof Eula>;

export const DeviceCodeResponse = Type.Object(
  {
    device_code: DeviceCode,
    user_code: UserCode,
    verification_uri: Type.String({
      format: 'uri',
      description:
        'The page to open on a phone or computer. A QR code may hold this address, never the ' +
        'user code: the player always types it.',
    }),
    expires_in: Type.Integer({ minimum: 1, description: 'Seconds until both codes expire.' }),
    interval: Type.Integer({
      minimum: 1,
      description: `Seconds to wait between two polls (now ${DEVICE_CODE_POLL_SECONDS}).`,
    }),
    eula: described(
      Eula,
      'The licence agreement (EULA) in force. Unless the player has accepted this version on this ' +
        'install, show it and ask, before you show the user code.',
    ),
  },
  {
    title: 'DeviceCodeResponse',
    description: 'The device authorization response of RFC 8628, and the EULA to accept.',
  },
);
export type DeviceCodeResponse = Static<typeof DeviceCodeResponse>;

export const TokenRequest = Type.Object(
  {
    device_code: DeviceCode,
    install_id: described(InstallId, 'The install that asked for the device code.'),
    eula_version: Type.Optional(
      described(
        EulaVersion,
        'The version of the EULA the player accepted in the game: the one that `eula` named when ' +
          'the activation started.',
      ),
    ),
  },
  { title: 'TokenRequest' },
);
export type TokenRequest = Static<typeof TokenRequest>;

export const TokenRefreshRequest = Type.Object(
  {
    refresh_token: RefreshToken,
    install_id: described(InstallId, 'The install the refresh token was given to.'),
    eula_version: Type.Optional(
      described(
        EulaVersion,
        'Sent once when the player has accepted a newer EULA since the last token, such as after ' +
          'an update. It is recorded if it is the one in force.',
      ),
    ),
  },
  { title: 'TokenRefreshRequest' },
);
export type TokenRefreshRequest = Static<typeof TokenRefreshRequest>;

export const TokenResponse = Type.Object(
  {
    token_type: Type.Literal('Bearer'),
    licence_token: LicenceToken,
    expires_in: Type.Integer({
      minimum: 1,
      description:
        `Seconds until the licence token expires (now ${LICENCE_TOKEN_DAYS} days). While online, ` +
        `refresh it once it is more than ${LICENCE_REFRESH_AFTER_HOURS} hours old.`,
    }),
    refresh_token: described(
      RefreshToken,
      'The refresh token to use next time. Store it before using the licence token, and forget the ' +
        'one before it.',
    ),
  },
  { title: 'TokenResponse' },
);
export type TokenResponse = Static<typeof TokenResponse>;
