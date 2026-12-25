import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { uuidv7 } from './ids';

/**
 * Secrets that someone holds and sends back as they are: a game its device code and its refresh
 * token (plan 8.2, 8.3), and a founder the release token for `release-cli` (8.4). Each is the ID of
 * its row and 32 random bytes. The row is found by the ID and keeps only a SHA-256 of the whole
 * text, compared in constant time, so neither a copy of the database nor the time an answer takes
 * gives a token away. With that much randomness a plain hash is enough. The prefix tells a person, a
 * log scrubber or a secret scanner what it is.
 */
export type OpaqueTokenKind = 'device_code' | 'refresh_token' | 'release_token';

const PREFIX: Record<OpaqueTokenKind, string> = {
  device_code: 'spd_',
  refresh_token: 'spr_',
  release_token: 'sprt_',
};

/** Any of these tokens, wherever it stands in a text, also right behind other letters (`%3Dspr_…`). */
export const OPAQUE_TOKEN_PATTERN = /sp(?:d|r|rt)_[A-Za-z0-9_-]{64}/g;

const ID_BYTES = 16;
const SECRET_BYTES = 32;

export interface OpaqueToken {
  /** The ID of the row that stands for it. */
  id: string;
  /** SHA-256 of the token in hex: all the database keeps of it. */
  hash: string;
}

/** A new token. `token` goes to whoever asked for it and nowhere else. */
export function newOpaqueToken(kind: OpaqueTokenKind): OpaqueToken & { token: string } {
  const id = uuidv7();
  const bytes = Buffer.concat([
    Buffer.from(id.replaceAll('-', ''), 'hex'),
    randomBytes(SECRET_BYTES),
  ]);
  const token = PREFIX[kind] + bytes.toString('base64url');
  return { id, token, hash: hashOf(token) };
}

/** The ID and hash of a token as it was sent, or null for anything not of this kind. */
export function readOpaqueToken(kind: OpaqueTokenKind, token: string): OpaqueToken | null {
  const prefix = PREFIX[kind];
  if (!token.startsWith(prefix)) return null;
  const body = token.slice(prefix.length);
  // 48 bytes are exactly 64 letters, so every one of them counts.
  if (!/^[A-Za-z0-9_-]{64}$/.test(body)) return null;
  const hex = Buffer.from(body, 'base64url')
    .toString('hex')
    .slice(0, ID_BYTES * 2);
  const id = hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  return { id, hash: hashOf(token) };
}

/** Whether two hashes are the same, in a time that does not depend on where they differ. */
export function sameHash(a: string, b: string): boolean {
  const [left, right] = [Buffer.from(a), Buffer.from(b)];
  return left.length === right.length && timingSafeEqual(left, right);
}

const hashOf = (token: string): string => createHash('sha256').update(token).digest('hex');
