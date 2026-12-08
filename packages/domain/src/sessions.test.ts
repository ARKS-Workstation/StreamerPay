import { describe, expect, it } from 'vitest';

import {
  clearSessionCookie,
  hashSessionToken,
  isSessionToken,
  newSessionToken,
  readSessionCookie,
  serializeSessionCookie,
  SESSION_COOKIE_NAME,
  sessionCookieAttributes,
} from './sessions';

describe('session tokens and the session cookie (plan 3.4 Auth)', () => {
  it('makes unguessable tokens and stores only their hash', () => {
    const tokens = new Set(Array.from({ length: 200 }, () => newSessionToken()));
    expect(tokens.size).toBe(200);
    for (const token of tokens) expect(isSessionToken(token)).toBe(true);
    const [token = ''] = tokens;
    expect(hashSessionToken(token)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashSessionToken(token)).not.toContain(token);
    expect(isSessionToken('short')).toBe(false);
    expect(isSessionToken(`${token}=`)).toBe(false);
    expect(isSessionToken(42)).toBe(false);
  });

  it('sets a __Host- cookie that is HttpOnly, Secure and SameSite=Lax', () => {
    const token = newSessionToken();
    const header = serializeSessionCookie(token, 3600.7);
    expect(header).toBe(
      `${SESSION_COOKIE_NAME}=${token}; Path=/; Max-Age=3600; HttpOnly; Secure; SameSite=Lax`,
    );
    expect(SESSION_COOKIE_NAME.startsWith('__Host-')).toBe(true);
    expect(header).not.toMatch(/Domain=/i);
    expect(clearSessionCookie()).toMatch(
      /^__Host-sp_session=; Path=\/; Max-Age=0; HttpOnly; Secure; SameSite=Lax$/,
    );
    expect(sessionCookieAttributes(-5)).toEqual({
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 0,
    });
    expect(() => serializeSessionCookie('x; Domain=evil.example', 60)).toThrow();
  });

  it('reads the token from a Cookie header, refusing duplicates and junk', () => {
    const token = newSessionToken();
    expect(readSessionCookie(`tz=Europe%2FStockholm; ${SESSION_COOKIE_NAME}=${token}`)).toBe(token);
    expect(readSessionCookie(`${SESSION_COOKIE_NAME}=${token};theme=dark`)).toBe(token);
    expect(readSessionCookie(undefined)).toBeNull();
    expect(readSessionCookie('sp_session=' + token)).toBeNull();
    expect(readSessionCookie(`${SESSION_COOKIE_NAME}=junk`)).toBeNull();
    expect(
      readSessionCookie(
        `${SESSION_COOKIE_NAME}=${token}; ${SESSION_COOKIE_NAME}=${newSessionToken()}`,
      ),
    ).toBeNull();
    expect(
      readSessionCookie(`${SESSION_COOKIE_NAME}=; ${SESSION_COOKIE_NAME}=${token}`),
    ).toBeNull();
    expect(readSessionCookie(`\t${SESSION_COOKIE_NAME} =${token} `)).toBe(token);
  });

  it('ignores look-alike names a sibling subdomain could set, as browsers do', () => {
    const real = newSessionToken();
    const planted = newSessionToken();
    // Browsers trim only spaces and tabs, so none of these is the __Host- cookie to them.
    for (const lookAlike of ['\u00a0', '\u000b', '\u000c', '\ufeff', '\u2003']) {
      expect(readSessionCookie(`${lookAlike}${SESSION_COOKIE_NAME}=${planted}`)).toBeNull();
      // Nor does one lock the real cookie out as a duplicate.
      expect(
        readSessionCookie(
          `${SESSION_COOKIE_NAME}=${real}; ${lookAlike}${SESSION_COOKIE_NAME}=${planted}`,
        ),
      ).toBe(real);
    }
    expect(readSessionCookie(`${SESSION_COOKIE_NAME}=\u00a0${real}`)).toBeNull();
  });

  it('reads a header padded with long runs of whitespace in linear time', () => {
    const token = newSessionToken();
    const padded = `a${' \t'.repeat(16_000)}b=1; ${SESSION_COOKIE_NAME}=${token}`;
    const started = performance.now();
    for (let i = 0; i < 10; i += 1) expect(readSessionCookie(padded)).toBe(token);
    // Quadratic trimming took about 100 ms per call here; linear takes well under 1 ms.
    expect(performance.now() - started).toBeLessThan(100);
  });
});
