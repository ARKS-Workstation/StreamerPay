import { describe, expect, it } from 'vitest';

import { checkCsrf, fromOwnPage, normalizeOrigin } from './csrf';

const ORIGINS = ['https://streamerpay.example'];
const headers =
  (values: Record<string, string>) =>
  (name: string): string | undefined =>
    values[name];

describe('CSRF check (plan 3.4 Auth)', () => {
  it('lets safe methods through whatever their headers say', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'get']) {
      expect(checkCsrf(method, headers({ 'sec-fetch-site': 'cross-site' }), ORIGINS)).toEqual({
        ok: true,
      });
    }
  });

  it('accepts a same-origin request, or one the person started', () => {
    for (const site of ['same-origin', 'none', 'Same-Origin']) {
      expect(checkCsrf('POST', headers({ 'sec-fetch-site': site }), ORIGINS)).toEqual({ ok: true });
    }
  });

  it('rejects a cross-site or same-site request from a page that is not ours', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'TRACE']) {
      expect(
        checkCsrf(
          method,
          headers({ 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' }),
          ORIGINS,
        ),
      ).toEqual({ ok: false, reason: 'cross_site' });
    }
    // A sibling subdomain is "same-site" but not ours.
    expect(
      checkCsrf(
        'POST',
        headers({ 'sec-fetch-site': 'same-site', origin: 'https://user.streamerpay.example' }),
        ORIGINS,
      ),
    ).toEqual({ ok: false, reason: 'cross_site' });
    // Claiming our origin does not help a browser that says the request is cross-site, unless
    // that origin really is listed (a second origin we serve).
    expect(
      checkCsrf(
        'POST',
        headers({ 'sec-fetch-site': 'same-site', origin: 'https://streamerpay.example' }),
        ORIGINS,
      ),
    ).toEqual({ ok: true });
  });

  it('falls back to the Origin header when Sec-Fetch-Site is missing', () => {
    const check = (origin: string) => checkCsrf('POST', headers({ origin }), ORIGINS);
    expect(check('https://streamerpay.example')).toEqual({ ok: true });
    expect(check('HTTPS://StreamerPay.example:443')).toEqual({ ok: true });
    expect(check('https://evil.example')).toEqual({ ok: false, reason: 'foreign_origin' });
    expect(check('http://streamerpay.example')).toEqual({ ok: false, reason: 'foreign_origin' });
    expect(check('https://streamerpay.example.evil.example')).toEqual({
      ok: false,
      reason: 'foreign_origin',
    });
    expect(check('null')).toEqual({ ok: false, reason: 'foreign_origin' });
    expect(check('not a url')).toEqual({ ok: false, reason: 'foreign_origin' });
  });

  it('rejects a state-changing request with neither header', () => {
    expect(checkCsrf('POST', headers({}), ORIGINS)).toEqual({ ok: false, reason: 'no_origin' });
    expect(
      checkCsrf('DELETE', headers({ referer: 'https://streamerpay.example/' }), ORIGINS),
    ).toEqual({
      ok: false,
      reason: 'no_origin',
    });
  });

  it('accepts only bare origins as allowed origins', () => {
    expect(normalizeOrigin('https://StreamerPay.example')).toBe('https://streamerpay.example');
    expect(() => normalizeOrigin('https://streamerpay.example/path')).toThrow(/not an origin/);
    expect(() => normalizeOrigin('https://user:pw@streamerpay.example')).toThrow(/not an origin/);
    expect(() => checkCsrf('POST', headers({}), ['https://streamerpay.example/x'])).toThrow();
  });
});

describe('coming from a page of ours (plan 12.1)', () => {
  const fromOurs = (values: Record<string, string>) => fromOwnPage(headers(values), ORIGINS);

  it('is what the browser says, whatever page it names', () => {
    expect(fromOurs({ 'sec-fetch-site': 'same-origin' })).toBe(true);
    expect(fromOurs({ 'sec-fetch-site': 'Same-Origin' })).toBe(true);
    // Another site, a sibling of ours, and what the person opened themself: a link in an app, a
    // bookmark, the address bar.
    for (const site of ['cross-site', 'same-site', 'none', 'anything']) {
      const values = { 'sec-fetch-site': site, referer: 'https://streamerpay.example/join' };
      expect(fromOurs(values), site).toBe(false);
    }
  });

  it('is read from the page that led here when the browser does not say', () => {
    expect(fromOurs({ referer: 'https://streamerpay.example/join?ref=MAYA' })).toBe(true);
    for (const referer of [
      'https://evil.example/https://streamerpay.example/join',
      'https://streamerpay.example.evil.example/join',
      'https://streamerpay.example@evil.example/join',
      'http://streamerpay.example/join',
      'https://shop.streamerpay.example/join',
      'about:blank',
      '/join',
      '',
    ]) {
      expect(fromOurs({ referer }), referer).toBe(false);
    }
  });

  it('is never assumed: an origin alone does not say it', () => {
    expect(fromOurs({})).toBe(false);
    expect(fromOurs({ origin: 'https://streamerpay.example' })).toBe(false);
  });
});
