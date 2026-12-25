import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { open, seal, type Keyring } from './keys';

/**
 * The OAuth `state` of a creator's platform sign-in (plan 9.1, P26). It carries what `/join` was
 * given, the lead token (T31) and who invited them (T49), through the platform and back, with
 * no cookie of their own: sealed with the sealing key, so it can be neither read nor made up. It
 * also holds a random nonce that a short-lived cookie holds too; the callback accepts the state
 * only from the browser that started the sign-in, so nobody can sign someone else into their
 * own account by sending them a callback link (login CSRF). It expires after
 * `SIGN_IN_STATE_SECONDS`.
 */
const CONTEXT = 'sign-in-state:v1';

/** How long a sign-in may take at the platform before it must start again. */
export const SIGN_IN_STATE_SECONDS = 600;

/** The platforms a creator signs in with (plan 9.1): Twitch, or Google for YouTube creators. */
export type SignInProvider = 'twitch' | 'google';

/**
 * The pages that ask for a sign-in of their own and get the person back afterwards, by name. A name
 * and never an address, so that no link can send someone who has just signed in to another site.
 */
export const SIGN_IN_RETURNS = [
  'account',
  'activate',
  'library',
  'new_address',
  'support',
  'ask',
  'payout_details',
] as const;
export type SignInReturn = (typeof SIGN_IN_RETURNS)[number];

/** The page that is named, or null for anything else. */
export const signInReturn = (value: unknown): SignInReturn | null =>
  SIGN_IN_RETURNS.find((page) => page === value) ?? null;

export interface SignInState {
  provider: SignInProvider;
  /** Matches the sign-in cookie of the browser that started it. */
  nonce: string;
  /** The `/join?t=` lead token, passed on unread: the callback reads it. */
  leadToken: string | null;
  /** The `/join?ref=` code of who invited them (plan 12.1), for the way back to `/join`. */
  ref: string | null;
  /**
   * The creator whose code that was when they pressed. The referral is theirs, whoever has the code
   * by the time the platform sends the person back.
   */
  inviterId: string | null;
  /** The page that asked for the sign-in, or null for a sign-up's next step. */
  returnTo: SignInReturn | null;
  expiresAt: Date;
}

/** A state of ours, read back. */
export interface OpenedSignInState extends SignInState {
  /** Its time is over: it signs nobody in. What it was given can still go back to its page. */
  expired: boolean;
}

/** A new nonce: 32 random bytes, base64url. */
export function newSignInNonce(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * The PKCE code verifier of a sign-in (RFC 7636), for a platform that takes one (Google). Made
 * from the nonce, which leaves us only sealed in the state and in the browser's own cookie, so
 * nobody who sees the callback's address could exchange its code, and nothing more is stored.
 */
export function signInCodeVerifier(nonce: string): string {
  return createHash('sha256').update(`sign-in-pkce:v1\u0000${nonce}`).digest('base64url');
}

const isNonce = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);

/** The state for the platform's authorization URL: `<key version>.<base64url>`. */
export function sealSignInState(keyring: Keyring, state: SignInState): string {
  if (!isNonce(state.nonce)) throw new Error('a sign-in state needs a nonce from newSignInNonce');
  const sealed = seal(
    keyring,
    JSON.stringify({
      p: state.provider,
      n: state.nonce,
      t: state.leadToken,
      r: state.ref,
      i: state.inviterId,
      b: state.returnTo,
      x: state.expiresAt.getTime(),
    }),
    CONTEXT,
  );
  return `${sealed.keyVersion}.${sealed.ciphertext.toString('base64url')}`;
}

/**
 * The state a callback was given, or null for anything not ours or for another platform. An
 * expired one opens too, and says so.
 */
export function openSignInState(
  keyring: Keyring,
  value: string | null | undefined,
  expected: { provider: SignInProvider; now: Date },
): OpenedSignInState | null {
  const match = /^(\d{1,4})\.([A-Za-z0-9_-]{40,1200})$/.exec(value ?? '');
  if (!match) return null;
  try {
    const plain = open(
      keyring,
      { keyVersion: Number(match[1]), ciphertext: Buffer.from(match[2] ?? '', 'base64url') },
      CONTEXT,
    );
    const { p, n, t, r, i, b, x } = JSON.parse(plain.toString('utf8')) as Record<string, unknown>;
    const text = (v: unknown) => (typeof v === 'string' && v !== '' ? v : null);
    if (p !== expected.provider || !isNonce(n) || typeof x !== 'number') return null;
    return {
      provider: expected.provider,
      nonce: n,
      leadToken: text(t),
      ref: text(r),
      inviterId: text(i),
      returnTo: signInReturn(b),
      expiresAt: new Date(x),
      expired: x <= expected.now.getTime(),
    };
  } catch {
    return null;
  }
}

/**
 * The cookie that ties a sign-in to its browser. `__Host-` (Secure, Path=/, no Domain); Lax, so
 * it comes back on the platform's top-level redirect to the callback; gone after the state
 * expires.
 */
export const SIGN_IN_COOKIE_NAME = '__Host-sp_sign_in';

export function serializeSignInCookie(nonce: string): string {
  return `${SIGN_IN_COOKIE_NAME}=${nonce}; Path=/; Max-Age=${SIGN_IN_STATE_SECONDS}; HttpOnly; Secure; SameSite=Lax`;
}

/** Deletes the sign-in cookie once the callback has used it. */
export function clearSignInCookie(): string {
  return `${SIGN_IN_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

/** The sign-in cookie's nonce from a Cookie header, or null. */
export function readSignInCookie(cookieHeader: string | null | undefined): string | null {
  for (const part of (cookieHeader ?? '').split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === SIGN_IN_COOKIE_NAME) {
      const value = rest.join('=');
      return isNonce(value) ? value : null;
    }
  }
  return null;
}

/** Whether the cookie's nonce is the state's, compared in constant time. */
export function sameBrowser(state: SignInState, cookieNonce: string | null): boolean {
  if (!cookieNonce) return false;
  const a = Buffer.from(state.nonce);
  const b = Buffer.from(cookieNonce);
  return a.length === b.length && timingSafeEqual(a, b);
}
