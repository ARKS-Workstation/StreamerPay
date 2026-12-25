import { createHash } from 'node:crypto';

import { OVERLAY_TICKET_MINUTES, OVERLAY_TICKET_RENEW_DAYS } from '@sp/config';

import { isUuidv7 } from './ids';
import { deriveSecret, open, seal, type Keyring } from './keys';
import { OVERLAY_PATH } from './overlay';

/**
 * The secrets of the stream overlay (plan 9.7, T39).
 *
 * The **token** in an overlay's address is the ID of its row and 128 bits that nobody can guess.
 * They come from a key of ours and that ID, not from a row: the database has only a SHA-256 of the
 * token, compared in constant time, and the dashboard can still give the streamer their address
 * again, which it could not if the token were random and thrown away. Whoever has a copy of the
 * database but not the key learns nothing.
 *
 * The **ticket** is what the overlay's page holds once it has shown the token. It is sealed, so the
 * page cannot read it, and it says which token it came from: that one has to be live wherever the
 * ticket is used, so an address that was changed takes its tickets with it.
 */
const TOKEN_PREFIX = 'spo_';
const TICKET_PREFIX = 'spot_';
const SECRET_BYTES = 16;
const TICKET_CONTEXT = 'overlay-ticket:v1';

const hashOf = (token: string): string => createHash('sha256').update(token).digest('hex');

export interface OverlayToken {
  /** The ID of the row that stands for it. */
  id: string;
  /** SHA-256 of the token in hex: all that the database keeps of it. */
  hash: string;
}

/** The token of the row `id`, by the key of `version`. The same whenever it is asked for. */
export function overlayToken(
  keyring: Keyring,
  id: string,
  version: number = keyring.current,
): OverlayToken & { token: string; keyVersion: number } {
  if (!isUuidv7(id)) throw new Error('an overlay token stands for a row, by its ID');
  const secret = deriveSecret(keyring, 'overlay-token:v1', id, version).subarray(0, SECRET_BYTES);
  const bytes = Buffer.concat([Buffer.from(id.replaceAll('-', ''), 'hex'), secret]);
  const token = TOKEN_PREFIX + bytes.toString('base64url');
  return { id, token, hash: hashOf(token), keyVersion: version };
}

/** The row and the hash of a token as it was sent, or null for anything that cannot be one. */
export function readOverlayToken(token: string): OverlayToken | null {
  if (!token.startsWith(TOKEN_PREFIX)) return null;
  const body = token.slice(TOKEN_PREFIX.length);
  if (!/^[A-Za-z0-9_-]{43}$/.test(body)) return null;
  const hex = Buffer.from(body, 'base64url').toString('hex').slice(0, 32);
  const id = hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  return isUuidv7(id) ? { id, hash: hashOf(token) } : null;
}

/** The address for OBS. The token stands behind the `#`, which a browser never sends anywhere. */
export const overlayUrl = (origin: string, token: string): string =>
  `${origin.replace(/\/+$/, '')}${OVERLAY_PATH}#${token}`;

export interface OverlayTicket {
  /** The row of the token it was given for. */
  tokenId: string;
  creatorId: string;
}

/** A new ticket for whoever showed a live token, or a ticket made from one. */
export function overlayTicket(keyring: Keyring, of: OverlayTicket, now: Date): string {
  const claims = { t: of.tokenId, c: of.creatorId, i: Math.floor(now.getTime() / 1000) };
  const sealed = seal(keyring, JSON.stringify(claims), TICKET_CONTEXT);
  return `${TICKET_PREFIX}${sealed.keyVersion}.${sealed.ciphertext.toString('base64url')}`;
}

/**
 * What a ticket says, or null for anything that is not one of ours. `asks` is for reading events,
 * for half an hour; `renews` is for a new ticket, for as long as a computer may have been away.
 */
export function readOverlayTicket(
  keyring: Keyring,
  ticket: string,
  now: Date,
): (OverlayTicket & { asks: boolean; renews: boolean }) | null {
  const [, version, sealed] = /^spot_(\d{1,5})\.([A-Za-z0-9_-]{60,400})$/.exec(ticket) ?? [];
  if (!version || !sealed) return null;
  try {
    const plain = open(
      keyring,
      { keyVersion: Number(version), ciphertext: Buffer.from(sealed, 'base64url') },
      TICKET_CONTEXT,
    );
    const claims = JSON.parse(plain.toString('utf8')) as { t: string; c: string; i: number };
    const age = now.getTime() / 1000 - claims.i;
    return {
      tokenId: claims.t,
      creatorId: claims.c,
      asks: age < OVERLAY_TICKET_MINUTES * 60,
      renews: age < OVERLAY_TICKET_RENEW_DAYS * 86_400,
    };
  } catch {
    return null;
  }
}

/**
 * An overlay's token or ticket, wherever it stands in a text: also right behind other letters, as in an
 * address whose `#` some tool has written as `%23`.
 */
export const OVERLAY_SECRET_PATTERN = /spot?_[A-Za-z0-9._-]{20,}/g;
