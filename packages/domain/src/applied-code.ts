import { CODE_PATTERN } from './codes';
import { readHostCookie } from './sessions';

/**
 * The creator code a buyer's browser carries (plan 6.1 step 1, T10, T11): what the store shows and
 * what the order form is filled with. It earns nothing by itself. The code on the paid order
 * decides commission, and the server checks it again there (6.2).
 */
export interface AppliedCode {
  /** In capitals, as `creator_codes` holds it. */
  code: string;
  /** From a link it is locked until the buyer removes it by hand; typed, it can be changed. */
  source: 'link' | 'typed';
  /** The link's `&s=` tag. It feeds statistics and never touches commission (T10). */
  tag: string | null;
}

/** As the database checks `visits.tracking_tag` and `orders.tracking_tag`. */
const TAG_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** A code as someone typed it or a link carries it, in capitals; null when it cannot be one. */
export function readCreatorCode(raw: string | null | undefined): string | null {
  const written = (raw ?? '').trim();
  // Checked before it is capitalized: other letters turn into ours there (ß into SS).
  return /^[A-Za-z0-9_]{3,20}$/.test(written) ? written.toUpperCase() : null;
}

/** A link's tag; null when it has none, or one that could not be ours, which is ignored. */
export function readTrackingTag(raw: string | null | undefined): string | null {
  return raw && TAG_PATTERN.test(raw) ? raw : null;
}

/**
 * The cookie is `__Host-` prefixed, HttpOnly and Lax, as the session's is, and holds the code and
 * the tag alone: `MAYA.video-12` or `MAYA.` from a link, `MAYA` when typed.
 */
export const CODE_COOKIE_NAME = '__Host-sp_code';

const attributes = (maxAge: number | null) =>
  `; Path=/${maxAge === null ? '' : `; Max-Age=${maxAge}`}; HttpOnly; Secure; SameSite=Lax`;

const cookieValue = ({ code, source, tag }: AppliedCode): string => {
  if (!CODE_PATTERN.test(code)) throw new Error('not a creator code');
  if (tag !== null && !TAG_PATTERN.test(tag)) throw new Error('not a tracking tag');
  return source === 'link' ? `${code}.${tag ?? ''}` : code;
};

/** A Set-Cookie value that applies `applied`; without a lifetime, until the browser closes. */
export function serializeCodeCookie(applied: AppliedCode, maxAgeSeconds: number | null): string {
  return `${CODE_COOKIE_NAME}=${cookieValue(applied)}${attributes(maxAgeSeconds)}`;
}

/** A Set-Cookie value that removes the code. */
export function clearCodeCookie(): string {
  return `${CODE_COOKIE_NAME}=${attributes(0)}`;
}

/** The code in a Cookie header, or null. Whether it can still be used is the database's to say. */
export function readCodeCookie(cookieHeader: string | null | undefined): AppliedCode | null {
  const value = readHostCookie(cookieHeader, CODE_COOKIE_NAME);
  if (value === null) return null;
  const dot = value.indexOf('.');
  const code = dot === -1 ? value : value.slice(0, dot);
  if (!CODE_PATTERN.test(code)) return null;
  return dot === -1
    ? { code, source: 'typed', tag: null }
    : { code, source: 'link', tag: readTrackingTag(value.slice(dot + 1)) };
}

/** `cookieHeader` as the browser will send it once it holds `applied`. */
export function withCodeCookie(
  cookieHeader: string | null | undefined,
  applied: AppliedCode,
): string {
  const others = (cookieHeader ?? '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part && part.split('=')[0]?.trim() !== CODE_COOKIE_NAME);
  return [...others, `${CODE_COOKIE_NAME}=${cookieValue(applied)}`].join('; ');
}

/** A code that can be used now, and whose it is. */
export interface CodeOwner {
  code: string;
  creatorId: string;
}

/**
 * Whether the code a browser carries keeps its place when a link or the code field brings
 * `next` (T11): a code applied from a link stays until the buyer removes it by hand, so nothing
 * that opens a page or fills a field, such as a coupon extension, can take a sale from the
 * streamer who brought the buyer. Another code of the same streamer may take its place, and a
 * typed code gives way to any. `carried` is what the browser holds, if that can still be used.
 */
export function keepsItsPlace(
  carried: (CodeOwner & Pick<AppliedCode, 'source'>) | null,
  next: CodeOwner,
): boolean {
  return carried?.source === 'link' && carried.creatorId !== next.creatorId;
}
