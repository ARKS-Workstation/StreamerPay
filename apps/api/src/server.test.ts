import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';

import { isUuidv7 } from '@sp/domain';
import { Type } from 'typebox';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from './errors';
import { buildServer, type ApiServer, type ServerOptions } from './server';

describe('api server (plan 3.1, 3.3, 3.6, 9.7)', () => {
  let app: ApiServer | undefined;
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(chunk.toString());
      done();
    },
  });

  const build = (options: ServerOptions = {}) => {
    lines.length = 0;
    app = buildServer({ logStream: sink, ...options });
    return app;
  };

  afterEach(async () => {
    await app?.close();
  });

  it('answers /healthz and, for the uptime monitor through the ingress, /v1/healthz, uncached', async () => {
    const server = build();
    for (const url of ['/healthz', '/v1/healthz']) {
      const response = await server.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ status: 'ok' });
      expect(response.headers['cache-control']).toBe('no-store');
    }
  });

  it('gives every request an ID, keeping a plausible incoming one, and logs it', async () => {
    const server = build();
    const kept = await server.inject({
      method: 'GET',
      url: '/healthz',
      headers: { 'x-request-id': 'req_api_0001' },
    });
    expect(kept.headers['x-request-id']).toBe('req_api_0001');
    const fresh = await server.inject({
      method: 'GET',
      url: '/healthz',
      headers: { 'x-request-id': 'bad id' },
    });
    expect(isUuidv7(String(fresh.headers['x-request-id']))).toBe(true);
    const logged = lines.map((line) => JSON.parse(line) as { requestId?: string });
    expect(logged.some((line) => line.requestId === 'req_api_0001')).toBe(true);
  });

  it('answers every error in one format, hiding the cause of a server error', async () => {
    const reportError = vi.fn();
    const server = build({
      reportError,
      routes: (scope) => {
        scope.post(
          '/t/validated',
          { schema: { body: Type.Object({ code: Type.String({ minLength: 3 }) }) } },
          async () => ({}),
        );
        scope.get('/t/expected', async () => {
          throw new ApiError(409, 'already_claimed', 'This boost slot is already claimed.');
        });
        scope.get('/t/broken', async () => {
          throw new Error('database password is p4ss');
        });
      },
    });
    const notFound = await server.inject({ method: 'GET', url: '/nope' });
    expect(notFound.statusCode).toBe(404);
    expect(notFound.json()).toEqual({
      error: {
        code: 'not_found',
        message: 'No such endpoint.',
        requestId: notFound.headers['x-request-id'],
      },
    });
    const invalid = await server.inject({
      method: 'POST',
      url: '/t/validated',
      payload: { code: 'x' },
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('invalid_request');
    const expected = await server.inject({ method: 'GET', url: '/t/expected' });
    expect(expected.statusCode).toBe(409);
    expect(expected.json().error).toMatchObject({
      code: 'already_claimed',
      message: 'This boost slot is already claimed.',
    });
    const broken = await server.inject({ method: 'GET', url: '/t/broken' });
    expect(broken.statusCode).toBe(500);
    expect(broken.json().error).toMatchObject({
      code: 'internal_error',
      message: 'Something went wrong on our side.',
    });
    expect(broken.body).not.toContain('p4ss');
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(reportError.mock.calls[0]?.[1]).toMatchObject({
      requestId: broken.headers['x-request-id'],
      route: '/t/broken',
    });
  });

  it('keeps the exact bytes of a webhook body, whatever its content type', async () => {
    const server = build({
      webhooks: (scope) => {
        scope.post('/echo', async (request) => ({
          sha256: createHash('sha256')
            .update(request.rawBody ?? Buffer.alloc(0))
            .digest('hex'),
          type: request.headers['content-type'],
        }));
      },
    });
    const body = '{"id":"evt_1",  "type":"charge.refunded"}\n';
    const json = await server.inject({
      method: 'POST',
      url: '/webhooks/echo',
      payload: body,
      headers: { 'content-type': 'application/json' },
    });
    expect(json.json()).toEqual({
      sha256: createHash('sha256').update(body).digest('hex'),
      type: 'application/json',
    });
    const atom = '<feed xmlns="http://www.w3.org/2005/Atom"></feed>';
    const xml = await server.inject({
      method: 'POST',
      url: '/webhooks/echo',
      payload: atom,
      headers: { 'content-type': 'application/atom+xml' },
    });
    expect(xml.json().sha256).toBe(createHash('sha256').update(atom).digest('hex'));
    // Outside /webhooks, JSON is parsed as usual and no raw body is kept.
    expect(server.hasContentTypeParser('application/atom+xml')).toBe(false);
  });

  it('takes the client IP only from the trusted proxy header', async () => {
    const routes = (scope: ApiServer) => {
      scope.get('/t/ip', async (request) => ({ ip: request.clientIp }));
    };
    const headers = { 'do-connecting-ip': '203.0.113.7', 'x-forwarded-for': '198.51.100.1' };
    const trusted = await build({ trustedProxyHeader: 'do-connecting-ip', routes }).inject({
      method: 'GET',
      url: '/t/ip',
      headers,
    });
    expect(trusted.json()).toEqual({ ip: '203.0.113.7' });
    await app?.close();
    const untrusted = await build({ routes }).inject({ method: 'GET', url: '/t/ip', headers });
    expect(untrusted.json()).toEqual({ ip: null });
  });

  it('gives routes the cached kill switches', async () => {
    const paused = new Set(['overlay_alerts']);
    const server = build({
      switches: {
        isPaused: async (name) => paused.has(name),
        statusBanner: async () => null,
        signupsOpen: async () => true,
      },
      routes: (scope) => {
        scope.get('/t/alerts', async (request) => ({
          paused: await request.server.switches?.isPaused('overlay_alerts'),
        }));
      },
    });
    expect((await server.inject({ method: 'GET', url: '/t/alerts' })).json()).toEqual({
      paused: true,
    });
    expect(build().switches).toBeNull();
  });

  it('keeps overlay and invite tokens, and client addresses, out of the logs', async () => {
    const server = build({ trustedProxyHeader: 'do-connecting-ip' });
    await server.inject({
      method: 'GET',
      url: '/join?ref=MAYAREF77',
      headers: { 'do-connecting-ip': '203.0.113.99' },
    });
    await server.inject({ method: 'GET', url: '/o/events?since=cursor42xyz' });
    const output = lines.join('');
    expect(output).toContain('/join[redacted]');
    expect(output).toContain('/o/events[redacted]');
    for (const hidden of ['MAYAREF77', 'cursor42xyz', '203.0.113.99']) {
      expect(output).not.toContain(hidden);
    }
  });
});
