import { Writable } from 'node:stream';

import { generateKeyEntry, isUuidv7 } from '@sp/domain';
import { NextRequest } from 'next/server';
import { describe, expect, it, vi } from 'vitest';

import { GET } from './app/healthz/route';
import { requestClientIp } from './lib/client-ip';
import { checkWebStartup } from './lib/env';
import { requestLogger, webLogger } from './lib/log';
import { contentSecurityPolicy, STATIC_SECURITY_HEADERS } from './lib/security-headers';
import { proxy } from './proxy';

describe('web app skeleton (plan 3.1, 3.6, 3.8)', () => {
  it('answers /healthz, uncached', async () => {
    const response = GET(new Request('https://streamerpay.example/healthz'));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('gives every request an ID, keeping a plausible incoming one', async () => {
    const kept = await proxy(
      new NextRequest('https://streamerpay.example/healthz', {
        headers: { 'x-request-id': 'req_0123456789' },
      }),
    );
    expect(kept.headers.get('x-request-id')).toBe('req_0123456789');
    // The route sees the same ID on its request.
    expect(kept.headers.get('x-middleware-request-x-request-id')).toBe('req_0123456789');
    const fresh = await proxy(
      new NextRequest('https://streamerpay.example/healthz', {
        headers: { 'x-request-id': 'bad id\n' },
      }),
    );
    expect(isUuidv7(fresh.headers.get('x-request-id') ?? '')).toBe(true);
  });

  it('sets a nonce CSP per request and the static security headers', async () => {
    const a = await proxy(new NextRequest('https://streamerpay.example/'));
    const b = await proxy(new NextRequest('https://streamerpay.example/'));
    const csp = a.headers.get('content-security-policy') ?? '';
    expect(csp).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'/);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toBe(b.headers.get('content-security-policy'));
    expect(contentSecurityPolicy('n', false)).not.toContain('unsafe-eval');
    // Forms post only to us, on every page, /join's included (its press ends on /join/go).
    expect(csp).toContain("form-action 'self';");
    const join = await proxy(new NextRequest('https://streamerpay.example/join?t=x'));
    expect(join.headers.get('content-security-policy')).toContain("form-action 'self';");
    const names = STATIC_SECURITY_HEADERS.map((h) => h.key);
    expect(names).toEqual(
      expect.arrayContaining([
        'Strict-Transport-Security',
        'Referrer-Policy',
        'X-Content-Type-Options',
      ]),
    );
  });

  it('opens the policy to the assets bucket on a game’s page alone (design 5.6)', async () => {
    const policy = async (path: string, assets: string) => {
      vi.resetModules();
      vi.stubEnv('ASSETS_ORIGIN', assets);
      const { proxy: fresh } = await import('./proxy');
      const response = await fresh(new NextRequest(`https://streamerpay.example${path}`));
      return response.headers.get('content-security-policy') ?? '';
    };
    vi.stubEnv('APP_ENV', 'test');
    // Whether a streamer is live is in the database, which is not here: their page keeps the plain
    // policy too, and the log says so.
    vi.stubEnv('LOG_LEVEL', 'fatal');
    try {
      const assets = 'https://assets.streamerpay.example';
      for (const path of ['/games/horror', '/games/Horror/', '/games/szr?code=MAYA']) {
        expect(await policy(path, assets), path).toContain(`; media-src 'self' ${assets};`);
      }
      // Everything else keeps the policy as it was, the page's own preview picture included.
      const plain = contentSecurityPolicy('n', false);
      for (const path of ['/', '/games', '/games/horror/preview', '/c/maya', '/join']) {
        const said = (await policy(path, assets)).replace(/'nonce-[^']+'/g, "'nonce-n'");
        expect(said, path).toBe(plain);
      }
      // With no bucket there is nothing to open to.
      expect(await policy('/games/horror', '')).not.toContain('media-src');
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it('writes the request ID on every log line', async () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(chunk.toString());
        done();
      },
    });
    const headers = new Headers({ 'x-request-id': 'req_logline01' });
    requestLogger(headers, webLogger('info', sink)).info('hello');
    await new Promise((resolve) => setImmediate(resolve));
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({
      requestId: 'req_logline01',
      service: 'web',
      msg: 'hello',
    });
  });

  it('reads the client IP only from the configured trusted proxy header', () => {
    const headers = new Headers({
      'do-connecting-ip': '203.0.113.7',
      'x-forwarded-for': '198.51.100.1',
    });
    expect(requestClientIp(headers, { TRUSTED_PROXY_HEADER: 'do-connecting-ip' })).toBe(
      '203.0.113.7',
    );
    expect(requestClientIp(headers, {})).toBeNull();
  });
});

describe('web start-up checks (instrumentation)', () => {
  const ca = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----';
  const complete = {
    APP_ENV: 'production',
    PUBLIC_ORIGIN: 'https://streamerpay.example',
    DATABASE_URL: 'postgres://app@db.example:25061/apps?sslmode=require',
    DATABASE_CA_CERT: ca,
    IP_HASH_KEYS: generateKeyEntry(1),
    ACCOUNT_HASH_KEYS: generateKeyEntry(1),
    SEALING_KEYS: generateKeyEntry(1),
    COMPANY_LEGAL_NAME: 'StreamerPay Games AB',
    COMPANY_POSTAL_ADDRESS: 'Storgatan 1, 111 22 Stockholm, Sweden',
    COMPANY_CONTACT_EMAIL: 'hello@streamerpay.com',
    // Creator sign-in (plan 9.1), required in production.
    TWITCH_CLIENT_ID: 'abcdefghij1234567890',
    TWITCH_CLIENT_SECRET: 'twitch-client-secret-0000',
    GOOGLE_CLIENT_ID: '123456789012-abcdef0123.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'google-client-secret-0000',
    YOUTUBE_API_KEY: 'youtube-key-000000000000',
    // The bot check on the notify-me form (plan 3.10).
    TURNSTILE_SITE_KEY: '0x4AAAAAAA000000000000',
    TURNSTILE_SECRET_KEY: '0x4AAAAAAA00000000000000000000000',
  };
  const without = (name: keyof typeof complete) =>
    Object.fromEntries(Object.entries(complete).filter(([key]) => key !== name));

  it('passes with every setting and key', () => {
    expect(() => checkWebStartup(complete)).not.toThrow();
  });

  it.each([
    ['DATABASE_URL', /DATABASE_URL/],
    ['DATABASE_CA_CERT', /DATABASE_CA_CERT/],
    ['PUBLIC_ORIGIN', /PUBLIC_ORIGIN/],
    ['SEALING_KEYS', /SEALING_KEYS is not set/],
    ['IP_HASH_KEYS', /IP_HASH_KEYS is not set/],
    // The public footer carries them (design 7.3).
    ['COMPANY_LEGAL_NAME', /COMPANY_LEGAL_NAME/],
    ['COMPANY_POSTAL_ADDRESS', /COMPANY_POSTAL_ADDRESS/],
    ['COMPANY_CONTACT_EMAIL', /COMPANY_CONTACT_EMAIL/],
    ['TWITCH_CLIENT_ID', /TWITCH_CLIENT_ID/],
    ['GOOGLE_CLIENT_ID', /GOOGLE_CLIENT_ID/],
    ['YOUTUBE_API_KEY', /YOUTUBE_API_KEY/],
    ['TURNSTILE_SITE_KEY', /TURNSTILE_SITE_KEY/],
    ['TURNSTILE_SECRET_KEY', /TURNSTILE_SECRET_KEY/],
  ] as const)('stops the server without %s', (name, message) => {
    expect(() => checkWebStartup(without(name))).toThrow(message);
  });

  it.each([
    ['COMPANY_LEGAL_NAME', 'Your company'],
    ['COMPANY_LEGAL_NAME', '[TBD]'],
    ['COMPANY_POSTAL_ADDRESS', 'Exempelgatan 1, 111 22 Stockholm, Sweden'],
    ['COMPANY_CONTACT_EMAIL', 'hello@streamerpay.example'],
    ['COMPANY_CONTACT_EMAIL', 'info@example.com'],
    ['COMPANY_VAT_ID', 'xxxxx'],
  ] as const)('stops a production server while %s is a placeholder', (name, value) => {
    expect(() => checkWebStartup({ ...complete, [name]: value })).toThrow(
      `${name} is malformed: still a placeholder`,
    );
    // Staging may run on made-up facts.
    expect(() => checkWebStartup({ ...complete, APP_ENV: 'staging', [name]: value })).not.toThrow();
  });

  it('starts without the assets bucket, and stops on an address that is not one', () => {
    expect(() =>
      checkWebStartup({ ...complete, ASSETS_ORIGIN: 'https://assets.streamerpay.example' }),
    ).not.toThrow();
    expect(() =>
      checkWebStartup({ ...complete, ASSETS_ORIGIN: 'http://assets.streamerpay.example' }),
    ).toThrow(/ASSETS_ORIGIN/);
  });

  it('starts without a key for the builds bucket, and stops on half of one', () => {
    const builds = {
      SPACES_ENDPOINT: 'https://ams3.digitaloceanspaces.com',
      BUILDS_BUCKET: 'streamerpay-staging-builds',
    };
    expect(() => checkWebStartup({ ...complete, ...builds })).not.toThrow();
    expect(() =>
      checkWebStartup({ ...complete, ...builds, BUILDS_ACCESS_KEY_ID: 'NOTAREALKEYID' }),
    ).toThrow(/BUILDS_SECRET_KEY/);
  });

  it('starts without a Claude key, and stops on one that is not, never showing it', () => {
    const key = `sk-ant-api03-${'x'.repeat(24)}`;
    expect(() => checkWebStartup({ ...complete, ANTHROPIC_API_KEY: key })).not.toThrow();
    expect(() => checkWebStartup({ ...complete, ANTHROPIC_API_KEY: 'not-a-key' })).toThrow(
      /^(?!.*not-a-key).*ANTHROPIC_API_KEY is malformed: a Claude API key/s,
    );
  });

  it('starts without a Stripe key, and in production stops on one that takes no money', () => {
    const key = (mode: 'test' | 'live') => ['sk', mode, 'a1'.repeat(12)].join('_');
    expect(() => checkWebStartup({ ...complete, STRIPE_SECRET_KEY: key('live') })).not.toThrow();
    expect(() => checkWebStartup({ ...complete, STRIPE_SECRET_KEY: key('test') })).toThrow(
      /STRIPE_SECRET_KEY is malformed: a test key/,
    );
  });

  it('stops the server on a malformed key, naming it but never its value', () => {
    const error = (() => {
      try {
        checkWebStartup({ ...complete, SEALING_KEYS: '1:c2hvcnQ=' });
      } catch (e) {
        return e as Error;
      }
      return undefined;
    })();
    expect(error?.message).toMatch(/SEALING_KEYS/);
    expect(error?.message).not.toContain('c2hvcnQ=');
  });
});
