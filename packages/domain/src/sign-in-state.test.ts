import { randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { parseKeyring } from './keys';
import {
  clearSignInCookie,
  newSignInNonce,
  openSignInState,
  readSignInCookie,
  sameBrowser,
  sealSignInState,
  serializeSignInCookie,
  signInReturn,
  SIGN_IN_COOKIE_NAME,
  SIGN_IN_STATE_SECONDS,
} from './sign-in-state';

const keyring = (version = 1) =>
  parseKeyring(`${version}:${randomBytes(32).toString('base64')}`, { min: 32, max: 32 }, 'TEST');

const NOW = new Date('2027-01-10T12:00:00Z');
const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

describe('the sealed OAuth state of a creator sign-in (plan 9.1, P26)', () => {
  const ring = keyring();
  const nonce = newSignInNonce();
  const state = {
    provider: 'twitch' as const,
    nonce,
    leadToken: '1.abc',
    ref: 'MAYA',
    inviterId: '01890a5d-ac96-774b-bcce-b302099a8057',
    returnTo: null,
    expiresAt: later(SIGN_IN_STATE_SECONDS),
  };

  it('carries the lead token and who invited them through the platform, unreadable on the way', () => {
    const sealed = sealSignInState(ring, state);
    expect(sealed).toMatch(/^1\.[A-Za-z0-9_-]+$/);
    const readable = Buffer.from(sealed.slice(2), 'base64url').toString('latin1');
    for (const carried of ['MAYA', '01890a5d', '1.abc']) expect(readable).not.toContain(carried);
    expect(openSignInState(ring, sealed, { provider: 'twitch', now: NOW })).toEqual({
      ...state,
      expired: false,
    });
    // Without a token or an inviter, each comes back as null.
    const bare = sealSignInState(ring, { ...state, leadToken: null, ref: null, inviterId: null });
    expect(openSignInState(ring, bare, { provider: 'twitch', now: NOW })).toMatchObject({
      leadToken: null,
      ref: null,
      inviterId: null,
    });
  });

  it('names the page that gets the person back, and only one of ours', () => {
    const opened = (returnTo: unknown) =>
      openSignInState(ring, sealSignInState(ring, { ...state, returnTo: returnTo as null }), {
        provider: 'twitch',
        now: NOW,
      })?.returnTo;
    expect(opened('activate')).toBe('activate');
    expect(opened('library')).toBe('library');
    expect(opened('new_address')).toBe('new_address');
    expect(opened('account')).toBe('account');
    for (const other of ['https://evil.example', '/activate', '//evil.example', 7, undefined]) {
      expect(opened(other)).toBeNull();
      expect(signInReturn(other)).toBeNull();
    }
  });

  it('says so once its time is over, and still gives back what it carried', () => {
    const sealed = sealSignInState(ring, state);
    const opened = (seconds: number) =>
      openSignInState(ring, sealed, { provider: 'twitch', now: later(seconds) });
    expect(opened(SIGN_IN_STATE_SECONDS - 1)?.expired).toBe(false);
    expect(opened(SIGN_IN_STATE_SECONDS)).toEqual({ ...state, expired: true });
  });

  it('is refused for another platform, under another key, or changed', () => {
    const sealed = sealSignInState(ring, state);
    expect(openSignInState(ring, sealed, { provider: 'google', now: NOW })).toBeNull();
    expect(openSignInState(keyring(), sealed, { provider: 'twitch', now: NOW })).toBeNull();
    const flipped = `${sealed.slice(0, -2)}${sealed.at(-2) === 'A' ? 'B' : 'A'}${sealed.slice(-1)}`;
    expect(openSignInState(ring, flipped, { provider: 'twitch', now: NOW })).toBeNull();
    for (const junk of [
      null,
      '',
      'state',
      '1.',
      `1.${'a'.repeat(30)}`,
      `99999.${'a'.repeat(60)}`,
    ]) {
      expect(openSignInState(ring, junk, { provider: 'twitch', now: NOW })).toBeNull();
    }
  });

  it('needs a nonce made for it', () => {
    expect(() => sealSignInState(ring, { ...state, nonce: 'short' })).toThrow(/nonce/);
    expect(newSignInNonce()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newSignInNonce()).not.toBe(newSignInNonce());
  });

  it('is accepted only from the browser whose cookie holds its nonce', () => {
    const cookie = serializeSignInCookie(nonce);
    expect(cookie).toBe(
      `${SIGN_IN_COOKIE_NAME}=${nonce}; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax`,
    );
    const header = `theme=dark; ${SIGN_IN_COOKIE_NAME}=${nonce}; other=1`;
    expect(readSignInCookie(header)).toBe(nonce);
    expect(sameBrowser(state, readSignInCookie(header))).toBe(true);
    expect(sameBrowser(state, newSignInNonce())).toBe(false);
    expect(sameBrowser(state, null)).toBe(false);
    expect(readSignInCookie(`${SIGN_IN_COOKIE_NAME}=not-a-nonce`)).toBeNull();
    expect(readSignInCookie(null)).toBeNull();
    expect(clearSignInCookie()).toContain('Max-Age=0');
  });
});
