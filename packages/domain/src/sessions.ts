import { createHash, randomBytes } from 'node:crypto';

/**
 * Session tokens and the session cookie (plan 3.4 Auth), shared by `web` and `api`.
 *
 * A token is 32 random bytes in base64url. Only its SHA-256 is stored (`sessions.token_hash`), so
 * a copy of the database cannot be replayed as cookies; the token's entropy makes a plain hash
 * enough, with no key to manage.
 *
 * The cookie is `__Host-` prefixed: browsers accept it only with Secure, Path=/ and no Domain, so
 * a sibling subdomain can neither set nor overwrite it. It is HttpOnly (no script reads it) and
 * SameSite=Lax (not sent on cross-site POSTs). Because it is host-only, `web` and `api` read the
 * same session only when people reach both on one origin (path routing on App Platform).
 */
export const SESSION_COOKIE_NAME = '__Host-sp_session';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** A fresh, unguessable session token. */
export function newSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

/** True for a string shaped like a token `newSessionToken()` makes; anything else is never looked up. */
export function isSessionToken(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_PATTERN.test(value);
}

/** The 64-hex SHA-256 the sessions table stores instead of the token. */
export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** The cookie's attributes, in the shape Next's `cookies().set()` takes. */
export interface SessionCookieAttributes {
  httpOnly: true;
  secure: true;
  sameSite: 'lax';
  path: '/';
  maxAge: number;
}

/** Attributes for a session cookie that lives `maxAgeSeconds` (0 deletes it). */
export function sessionCookieAttributes(maxAgeSeconds: number): SessionCookieAttributes {
  return {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    path: '/',
    maxAge: Math.max(0, Math.floor(maxAgeSeconds)),
  };
}

/** A Set-Cookie header value carrying `token` for `maxAgeSeconds`. */
export function serializeSessionCookie(token: string, maxAgeSeconds: number): string {
  if (!isSessionToken(token)) throw new Error('not a session token');
  const { maxAge } = sessionCookieAttributes(maxAgeSeconds);
  return `${SESSION_COOKIE_NAME}=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

/** A Set-Cookie header value that deletes the session cookie. */
export function clearSessionCookie(): string {
  return `${SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

const isCookieSpace = (code: number): boolean => code === 0x20 || code === 0x09;

/**
 * Browsers trim only spaces and tabs around a cookie's name and value (RFC 6265bis). A plain
 * scan from each end: a trailing-whitespace regex backtracks quadratically on a long run of
 * spaces, which any visitor could send.
 */
function trimCookieSpace(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && isCookieSpace(value.charCodeAt(start))) start += 1;
  while (end > start && isCookieSpace(value.charCodeAt(end - 1))) end -= 1;
  return value.slice(start, end);
}

/**
 * The value of our cookie `name` in a Cookie header, or null when it is not there. A header with
 * the cookie twice gives null: that does not come from a browser that obeyed the prefix rules.
 * Names are compared exactly as browsers store them: a cookie whose name only looks like ours
 * after wider trimming (such as a leading no-break space, which a sibling subdomain could set)
 * is someone else's cookie, not ours.
 */
export function readHostCookie(
  cookieHeader: string | null | undefined,
  name: string,
): string | null {
  if (!cookieHeader) return null;
  let found: string | null = null;
  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    if (trimCookieSpace(part.slice(0, separator)) !== name) continue;
    if (found !== null) return null;
    found = trimCookieSpace(part.slice(separator + 1));
  }
  return found;
}

/** The session token in a Cookie header, or null when there is none or it is not a token. */
export function readSessionCookie(cookieHeader: string | null | undefined): string | null {
  const found = readHostCookie(cookieHeader, SESSION_COOKIE_NAME);
  return isSessionToken(found) ? found : null;
}
