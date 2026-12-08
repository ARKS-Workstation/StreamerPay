import { Writable } from 'node:stream';

import { isUuidv7 } from '@sp/domain';
import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';

import { GET } from './app/healthz/route';
import { requestClientIp } from './lib/client-ip';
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

  it('gives every request an ID, keeping a plausible incoming one', () => {
    const kept = proxy(
      new NextRequest('https://streamerpay.example/healthz', {
        headers: { 'x-request-id': 'req_0123456789' },
      }),
    );
    expect(kept.headers.get('x-request-id')).toBe('req_0123456789');
    // The route sees the same ID on its request.
    expect(kept.headers.get('x-middleware-request-x-request-id')).toBe('req_0123456789');
    const fresh = proxy(
      new NextRequest('https://streamerpay.example/healthz', {
        headers: { 'x-request-id': 'bad id\n' },
      }),
    );
    expect(isUuidv7(fresh.headers.get('x-request-id') ?? '')).toBe(true);
  });

  it('sets a nonce CSP per request and the static security headers', () => {
    const a = proxy(new NextRequest('https://streamerpay.example/'));
    const b = proxy(new NextRequest('https://streamerpay.example/'));
    const csp = a.headers.get('content-security-policy') ?? '';
    expect(csp).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'/);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toBe(b.headers.get('content-security-policy'));
    expect(contentSecurityPolicy('n', false)).not.toContain('unsafe-eval');
    const names = STATIC_SECURITY_HEADERS.map((h) => h.key);
    expect(names).toEqual(
      expect.arrayContaining([
        'Strict-Transport-Security',
        'Referrer-Policy',
        'X-Content-Type-Options',
      ]),
    );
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
