import { createSessionStore, migrate } from '@sp/db';
import { newSessionToken, SESSION_COOKIE_NAME } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { buildServer, type ApiServer } from './server';
import { endSession, requireSession, signedIn, startSession } from './sessions';

const ORIGIN = 'https://streamerpay.example';

describe('sessions and CSRF on the api (plan 3.4 Auth)', () => {
  const db = useTestDatabase();
  let app: ApiServer | undefined;
  let now = new Date('2027-04-01T09:00:00Z');
  let userId = '';

  beforeAll(async () => {
    await migrate(db.url);
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized)
      VALUES ('founder@example.test', 'founder@example.test') RETURNING id
    `;
    userId = user?.id ?? '';
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterEach(async () => {
    await app?.close();
  });

  const build = () => {
    app = buildServer({
      logLevel: 'silent',
      publicOrigin: ORIGIN,
      sessions: createSessionStore(db.sql, { clock: () => now }),
      routes: (scope) => {
        scope.post('/t/sign-in', async (request, reply) => {
          const { method } = request.body as { method: 'email_code' | 'passkey' };
          await startSession(request, reply, { userId, method });
          return { ok: true };
        });
        scope.post('/t/sign-out', async (request, reply) => {
          await endSession(request, reply);
          return { ok: true };
        });
        scope.get('/t/me', { preHandler: requireSession() }, async (request) => ({
          userId: (await signedIn(request)).userId,
        }));
        scope.post('/t/console', { preHandler: requireSession(['passkey']) }, async () => ({
          ok: true,
        }));
        scope.post('/t/public-form', async () => ({ ok: true }));
      },
      webhooks: (scope) => {
        scope.post('/provider', async () => ({ received: true }));
        scope.post('/peek', async (request) => ({ session: await request.session() }));
      },
    });
    return app;
  };

  const sameOrigin = { 'sec-fetch-site': 'same-origin' };
  const cookieOf = (setCookie: string | string[] | undefined): string => {
    const header = Array.isArray(setCookie) ? setCookie[0] : setCookie;
    return (header ?? '').split(';')[0] ?? '';
  };

  it('refuses a state-changing request from another site, and lets same-origin ones through', async () => {
    const server = build();
    const post = (headers: Record<string, string>) =>
      server.inject({ method: 'POST', url: '/t/public-form', payload: {}, headers });

    const refusedHeaders: Record<string, string>[] = [
      { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' },
      { 'sec-fetch-site': 'same-site', origin: 'https://shop.streamerpay.example' },
      { origin: 'https://evil.example' },
      { origin: 'null' },
      {},
    ];
    for (const headers of refusedHeaders) {
      const refused = await post(headers);
      expect(refused.statusCode).toBe(403);
      expect(refused.json().error).toMatchObject({
        code: 'csrf_refused',
        message: 'This request did not come from StreamerPay, so it was refused.',
      });
    }
    expect((await post(sameOrigin)).statusCode).toBe(200);
    expect((await post({ origin: ORIGIN })).statusCode).toBe(200);
    // Reads are never refused, and unknown routes still answer 404.
    expect(
      (
        await server.inject({
          method: 'GET',
          url: '/healthz',
          headers: { origin: 'https://evil.example' },
        })
      ).statusCode,
    ).toBe(200);
    expect((await server.inject({ method: 'POST', url: '/t/missing' })).statusCode).toBe(404);
  });

  it('refuses a cross-site sign-in (login CSRF) and sign-out', async () => {
    const server = build();
    const crossSite = { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' };
    const signIn = await server.inject({
      method: 'POST',
      url: '/t/sign-in',
      payload: { method: 'email_code' },
      headers: crossSite,
    });
    expect(signIn.statusCode).toBe(403);
    expect(signIn.headers['set-cookie']).toBeUndefined();
    const signOut = await server.inject({ method: 'POST', url: '/t/sign-out', headers: crossSite });
    expect(signOut.statusCode).toBe(403);
  });

  it('lets webhooks through without the check, and never gives them the session', async () => {
    const server = build();
    const delivered = await server.inject({
      method: 'POST',
      url: '/webhooks/provider',
      payload: '{}',
      headers: { 'content-type': 'application/json' },
    });
    expect(delivered.statusCode).toBe(200);
    const peek = await server.inject({
      method: 'POST',
      url: '/webhooks/peek',
      payload: '{}',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${newSessionToken()}` },
    });
    expect(peek.statusCode).toBe(500);
  });

  it('signs in with a secure cookie, rotates it on the next sign-in, and signs out', async () => {
    const server = build();
    now = new Date('2027-04-01T09:00:00Z');
    const signIn = await server.inject({
      method: 'POST',
      url: '/t/sign-in',
      payload: { method: 'email_code' },
      headers: sameOrigin,
    });
    expect(signIn.statusCode).toBe(200);
    expect(signIn.headers['cache-control']).toBe('no-store');
    const setCookie = String(signIn.headers['set-cookie']);
    expect(setCookie).toMatch(
      /^__Host-sp_session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax$/,
    );
    const cookie = cookieOf(signIn.headers['set-cookie']);

    const me = await server.inject({ method: 'GET', url: '/t/me', headers: { cookie } });
    expect(me.json()).toEqual({ userId });

    // Signing in again (here to the console) replaces the cookie; the old one stops working.
    const rotated = await server.inject({
      method: 'POST',
      url: '/t/sign-in',
      payload: { method: 'passkey' },
      headers: { ...sameOrigin, cookie },
    });
    const rotatedCookie = cookieOf(rotated.headers['set-cookie']);
    expect(rotatedCookie).not.toBe(cookie);
    expect(
      (await server.inject({ method: 'GET', url: '/t/me', headers: { cookie } })).statusCode,
    ).toBe(401);
    expect(
      (await server.inject({ method: 'GET', url: '/t/me', headers: { cookie: rotatedCookie } }))
        .statusCode,
    ).toBe(200);

    const signOut = await server.inject({
      method: 'POST',
      url: '/t/sign-out',
      headers: { ...sameOrigin, cookie: rotatedCookie },
    });
    expect(String(signOut.headers['set-cookie'])).toMatch(
      /^__Host-sp_session=; Path=\/; Max-Age=0;/,
    );
    expect(
      (await server.inject({ method: 'GET', url: '/t/me', headers: { cookie: rotatedCookie } }))
        .statusCode,
    ).toBe(401);
  });

  it('answers 401 once a session has expired, without touching the cookie', async () => {
    const server = build();
    now = new Date('2027-04-02T09:00:00Z');
    const signIn = await server.inject({
      method: 'POST',
      url: '/t/sign-in',
      payload: { method: 'passkey' },
      headers: sameOrigin,
    });
    const cookie = cookieOf(signIn.headers['set-cookie']);
    now = new Date('2027-04-02T09:29:00Z');
    expect(
      (await server.inject({ method: 'GET', url: '/t/me', headers: { cookie } })).statusCode,
    ).toBe(200);
    now = new Date('2027-04-02T10:00:00Z');
    const expired = await server.inject({ method: 'GET', url: '/t/me', headers: { cookie } });
    expect(expired.statusCode).toBe(401);
    expect(expired.json().error).toMatchObject({ code: 'unauthorized' });
    expect(expired.headers['cache-control']).toBe('no-store');
    expect(expired.headers['set-cookie']).toBeUndefined();
    const anonymous = await server.inject({ method: 'GET', url: '/t/me' });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.headers['set-cookie']).toBeUndefined();
  });

  it('does not let a request still carrying the old cookie delete the new one', async () => {
    const server = build();
    now = new Date('2027-04-02T12:00:00Z');
    const old = cookieOf(
      (
        await server.inject({
          method: 'POST',
          url: '/t/sign-in',
          payload: { method: 'email_code' },
          headers: sameOrigin,
        })
      ).headers['set-cookie'],
    );
    // The person signs in again (a passkey step-up) while a poll with the old cookie is in flight.
    const fresh = await server.inject({
      method: 'POST',
      url: '/t/sign-in',
      payload: { method: 'passkey' },
      headers: { ...sameOrigin, cookie: old },
    });
    const late = await server.inject({ method: 'GET', url: '/t/me', headers: { cookie: old } });
    expect(late.statusCode).toBe(401);
    // Had this answer carried a delete, a browser applying it last would lose the new cookie.
    expect(late.headers['set-cookie']).toBeUndefined();
    const newCookie = cookieOf(fresh.headers['set-cookie']);
    expect(
      (await server.inject({ method: 'GET', url: '/t/me', headers: { cookie: newCookie } }))
        .statusCode,
    ).toBe(200);
  });

  it('keeps console routes to passkey sessions', async () => {
    const server = build();
    now = new Date('2027-04-03T09:00:00Z');
    const buyer = cookieOf(
      (
        await server.inject({
          method: 'POST',
          url: '/t/sign-in',
          payload: { method: 'email_code' },
          headers: sameOrigin,
        })
      ).headers['set-cookie'],
    );
    const consoleCall = await server.inject({
      method: 'POST',
      url: '/t/console',
      headers: { ...sameOrigin, cookie: buyer },
    });
    expect(consoleCall.statusCode).toBe(401);
    // The buyer's session itself is fine: it is not cleared.
    expect(consoleCall.headers['set-cookie']).toBeUndefined();
  });
});
