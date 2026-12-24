import { LicenceClaims, LicenceHeader, LicenceToken, type LicenceKind } from '@sp/api-contract';
import { SIGNING_PUBLIC_KEYS } from '@sp/config';
import { Value } from 'typebox/value';

import {
  parseSigningKey,
  readPublicKeys,
  SigningKeyError,
  TrustedKeys,
  type SigningKey,
} from './signing-keys';

/**
 * Licence tokens (plan 8.3, T58): the signed JWTs that let a game play without a connection. The
 * algorithm is RS256 and nothing else. What a token says about itself is never believed before its
 * signature is checked, and the signature is checked on the text as it came.
 */

/** Every licence token is made for games. A token for anything else is not one, whoever signed it. */
const AUDIENCE = 'streamerpay-game';

export interface NewLicenceToken {
  /** One for each environment (`LicenceKeys`). */
  issuer: string;
  /** The ID of its row, by which it can be revoked. */
  tokenId: string;
  /** Both in whole seconds, which is all a JWT can say. */
  issuedAt: Date;
  expiresAt: Date;
  entitlementId: string;
  /** The game's permanent ID, its slug. */
  game: string;
  kind: LicenceKind;
  installId: string;
}

export class LicenceTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LicenceTokenError';
  }
}

/**
 * Signs a licence token. The result is read back the way a game reads it, so no player ever gets
 * one that their game would refuse.
 */
export function signLicenceToken(licence: NewLicenceToken, key: SigningKey): string {
  const header: LicenceHeader = { alg: 'RS256', typ: 'licence+jwt', kid: key.kid };
  const claims: LicenceClaims = {
    iss: licence.issuer,
    aud: AUDIENCE,
    jti: licence.tokenId,
    iat: licence.issuedAt.getTime() / 1000,
    exp: licence.expiresAt.getTime() / 1000,
    entitlement_id: licence.entitlementId,
    game: licence.game,
    kind: licence.kind,
    install_id: licence.installId,
  };
  const signed = `${toPart(header)}.${toPart(claims)}`;
  const token = `${signed}.${key.sign(Buffer.from(signed, 'ascii')).toString('base64url')}`;
  const verdict = verifyLicenceToken(token, {
    trusted: new TrustedKeys([key]),
    issuer: licence.issuer,
    now: licence.issuedAt,
    game: licence.game,
    installId: licence.installId,
  });
  if (!verdict.ok) {
    throw new LicenceTokenError(`Games would refuse this licence token: ${verdict.reason}`);
  }
  return token;
}

export type LicenceTokenRefusal =
  | 'malformed'
  | 'wrong_algorithm'
  | 'unknown_key'
  | 'bad_signature'
  | 'wrong_issuer'
  | 'wrong_audience'
  | 'expired'
  | 'wrong_game'
  | 'wrong_install';

export type LicenceTokenVerdict =
  { ok: true; claims: LicenceClaims } | { ok: false; reason: LicenceTokenRefusal };

const refuse = (reason: LicenceTokenRefusal): LicenceTokenVerdict => ({ ok: false, reason });

export interface LicenceTokenCheck {
  trusted: TrustedKeys;
  issuer: string;
  now: Date;
  /** The game and the install this is. A game gives both; the server asks its database instead. */
  game?: string;
  installId?: string;
}

/** Whether this is a licence token that holds now, and what it says (the contract's three steps). */
export function verifyLicenceToken(
  token: string,
  { trusted, issuer, now, game, installId }: LicenceTokenCheck,
): LicenceTokenVerdict {
  const parts = token.split('.');
  const [first = '', second = '', third = ''] = parts;
  const header = fromPart(first);
  if (parts.length !== 3 || !isRecord(header)) return refuse('malformed');
  // Before anything else in it: whoever writes a token does not choose how it is checked.
  if (header.alg !== 'RS256') return refuse('wrong_algorithm');
  // `crit` names extensions that whoever checks the token must know (RFC 7515). There are none.
  if (
    !Value.Check(LicenceToken, token) ||
    !Value.Check(LicenceHeader, header) ||
    'crit' in header
  ) {
    return refuse('malformed');
  }
  if (!trusted.has(header.kid)) return refuse('unknown_key');
  const signed = Buffer.from(`${first}.${second}`, 'ascii');
  const signature = fromBase64url(third);
  if (!signature || !trusted.verify(header.kid, signed, signature)) return refuse('bad_signature');

  const claims = fromPart(second);
  if (!isRecord(claims)) return refuse('malformed');
  if (claims.iss !== issuer) return refuse('wrong_issuer');
  if (claims.aud !== AUDIENCE) return refuse('wrong_audience');
  if (!Value.Check(LicenceClaims, claims)) return refuse('malformed');
  if (game !== undefined && claims.game !== game) return refuse('wrong_game');
  if (installId !== undefined && claims.install_id.toLowerCase() !== installId.toLowerCase()) {
    return refuse('wrong_install');
  }
  if (claims.exp * 1000 <= now.getTime()) return refuse('expired');
  return { ok: true, claims };
}

const toPart = (value: object): string =>
  Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');

/** Written the one right way, so no two texts are the same token. */
function fromBase64url(text: string): Buffer | null {
  const bytes = Buffer.from(text, 'base64url');
  return bytes.toString('base64url') === text ? bytes : null;
}

function fromPart(part: string): unknown {
  const bytes = fromBase64url(part);
  if (!bytes) return undefined;
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** What the api signs licence tokens with, and what it checks them against. */
export interface LicenceKeys {
  key: SigningKey;
  /** The company's licence keys, a former one included until its last token has expired. */
  trusted: TrustedKeys;
  /**
   * The `iss` of its tokens. Staging and production sign with the same key, so this is what keeps a
   * token of one out of the other.
   */
  issuer: string;
}

/**
 * The licence keys of this process, or null while LICENCE_SIGNING_KEY is not set. On staging and
 * production the key has to be one that the games ship with: the current or the next of
 * `packages/config/signing-keys.json`. An error names the variable and the key's ID, never the key.
 */
export function loadLicenceKeys(
  env: { APP_ENV: string; LICENCE_SIGNING_KEY?: string | undefined },
  list: unknown = SIGNING_PUBLIC_KEYS,
): LicenceKeys | null {
  const name = 'LICENCE_SIGNING_KEY';
  if (!env.LICENCE_SIGNING_KEY) return null;
  const live = env.APP_ENV === 'staging' || env.APP_ENV === 'production';
  const key = parseSigningKey(env.LICENCE_SIGNING_KEY, {
    name,
    purpose: 'licence',
    allowTestKeys: !live,
  });
  const { licence: listed } = readPublicKeys(list);
  const own = listed.find(({ kid }) => kid === key.kid);
  if (live && (!own || own.slot === 'former')) {
    throw new SigningKeyError(
      `${name} holds ${key.kid}, which is not the current or next licence key of signing-keys.json`,
    );
  }
  return {
    key,
    trusted: new TrustedKeys(own ? listed : [...listed, key]),
    issuer: env.APP_ENV === 'production' ? 'streamerpay' : `streamerpay-${env.APP_ENV}`,
  };
}
