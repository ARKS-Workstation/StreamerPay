import { createSessionStore, migrate, type SessionStore } from '@sp/db';
import { SESSION_COOKIE_NAME } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { NextRequest } from 'next/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { currentSession, endSession, startSession, withCookie, withSession } from './lib/session';
import { proxy } from './proxy';

const ORIGIN = 'https://streamerpay.example';

describe('CSRF on every state-changing web request (plan 3.4 Auth)', () => {
  beforeAll(() => {
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('PUBLIC_ORIGIN', ORIGIN);
  });

  const post = (headers: Record<string, string>, method = 'POST') =>
    proxy(new NextRequest(`${ORIGIN}/api/anything`, { method, headers, body: '{}' }));

  it('refuses a request from another site with 403, before any route or Server Action runs', async () => {
    const refusedHeaders: Record<string, string>[] = [
      { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' },
      { 'sec-fetch-site': 'same-site', origin: 'https://shop.streamerpay.example' },
      { origin: 'https://evil.example' },
      { 'next-action': 'abc123', origin: 'https://evil.example' },
      {},
    ];
    for (const headers of refusedHeaders) {
      const refused = await post(headers);
      expect(refused.status).toBe(403);
      expect(refused.headers.get('x-middleware-next')).toBeNull();
      expect(refused.headers.get('cache-control')).toBe('no-store');
      const body = (await refused.json()) as { error: { code: string; requestId: string } };
      expect(body.error.code).toBe('csrf_refused');
      expect(body.error.requestId).toBe(refused.headers.get('x-request-id'));
    }
    expect((await post({ 'sec-fetch-site': 'cross-site' }, 'DELETE')).status).toBe(403);
  });

  it('passes same-origin requests and every read', async () => {
    const fetched = await post({ 'sec-fetch-site': 'same-origin' });
    expect(fetched.headers.get('x-middleware-next')).toBe('1');
    expect((await post({ origin: ORIGIN })).headers.get('x-middleware-next')).toBe('1');
    const read = await proxy(
      new NextRequest(`${ORIGIN}/games`, { headers: { 'sec-fetch-site': 'cross-site' } }),
    );
    expect(read.headers.get('x-middleware-next')).toBe('1');
  });

  it("lets only the one-click unsubscribe through without an origin (RFC 8058: the mail provider's servers post it)", async () => {
    const at = (path: string, headers: Record<string, string> = {}) =>
      proxy(
        new NextRequest(`${ORIGIN}${path}?t=1.abc`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
          body: 'List-Unsubscribe=One-Click',
        }),
      );
    expect((await at('/unsubscribe/one-click')).headers.get('x-middleware-next')).toBe('1');
    const mailed = await at('/unsubscribe/one-click', { origin: 'https://mail.example' });
    expect(mailed.headers.get('x-middleware-next')).toBe('1');
    // The page's button and the preferences still need our origin; so does a near miss.
    for (const path of [
      '/unsubscribe/confirm',
      '/unsubscribe/preferences/save',
      '/unsubscribe/one-click/x',
      '/unsubscribe/one-click/',
    ]) {
      expect((await at(path)).status).toBe(403);
    }
  });
});

describe('cookie sessions in web route handlers (plan 3.4 Auth)', () => {
  const db = useTestDatabase();
  let store: SessionStore;
  let now = new Date('2027-05-01T09:00:00Z');
  let userId = '';

  beforeAll(async () => {
    await migrate(db.url);
    store = createSessionStore(db.sql, { clock: () => now });
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized)
      VALUES ('buyer@example.test', 'buyer@example.test') RETURNING id
    `;
    userId = user?.id ?? '';
  }, DATABASE_HOOK_TIMEOUT_MS);

  const request = (cookie?: string) =>
    new Request(`${ORIGIN}/library`, {
      method: 'POST',
      headers: { 'x-request-id': 'req_web_session', ...(cookie ? { cookie } : {}) },
    });
  const cookieOf = (response: Response) =>
    (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  // Built per call: the store exists only once the database is migrated.
  const me = (req: Request, context: object) =>
    withSession<object>(
      async (_request, _context, session) => Response.json({ userId: session.userId }),
      { store },
    )(req, context);

  it('signs in with a secure cookie, rotates it, and signs out', async () => {
    const first = await startSession(request(), { userId, method: 'email_code' }, store);
    const response = withCookie(Response.json({ ok: true }), first.setCookie);
    expect(response.headers.get('set-cookie')).toMatch(
      new RegExp(
        `^${SESSION_COOKIE_NAME}=[A-Za-z0-9_-]{43}; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax$`,
      ),
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    const cookie = cookieOf(response);
    expect((await currentSession(new Headers({ cookie }), store))?.userId).toBe(userId);
    expect(await (await me(request(cookie), {})).json()).toEqual({ userId });

    const second = await startSession(request(cookie), { userId, method: 'google' }, store);
    const rotated = cookieOf(withCookie(new Response(null), second.setCookie));
    expect(rotated).not.toBe(cookie);
    expect(await currentSession(new Headers({ cookie }), store)).toBeNull();

    const cleared = await endSession(request(rotated), store);
    expect(cleared).toMatch(/Max-Age=0/);
    expect(await currentSession(new Headers({ cookie: rotated }), store)).toBeNull();
  });

  it('answers 401 when signed out or expired, leaving the cookie alone', async () => {
    const anonymous = await me(request(), {});
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toEqual({
      error: {
        code: 'unauthorized',
        message: 'Sign in to continue.',
        requestId: 'req_web_session',
      },
    });
    expect(anonymous.headers.get('set-cookie')).toBeNull();

    now = new Date('2027-05-02T09:00:00Z');
    const { setCookie } = await startSession(request(), { userId, method: 'email_code' }, store);
    const cookie = setCookie.split(';')[0] ?? '';
    now = new Date('2027-05-09T09:00:01Z');
    const expired = await me(request(cookie), {});
    expect(expired.status).toBe(401);
    // A late answer for an old cookie must never delete a newer one the browser holds.
    expect(expired.headers.get('set-cookie')).toBeNull();
  });

  it('sets the cookie on any response, redirects included', async () => {
    now = new Date('2027-05-11T09:00:00Z');
    const { setCookie } = await startSession(request(), { userId, method: 'email_code' }, store);
    const redirect = withCookie(Response.redirect(`${ORIGIN}/library`, 303), setCookie);
    expect(redirect.status).toBe(303);
    expect(redirect.headers.get('location')).toBe(`${ORIGIN}/library`);
    expect(redirect.headers.get('set-cookie')).toBe(setCookie);
    expect(redirect.headers.get('cache-control')).toBe('no-store');
    const body = withCookie(Response.json({ ok: true }, { status: 201 }), setCookie);
    expect(body.status).toBe(201);
    expect(await body.json()).toEqual({ ok: true });
  });

  it('keeps passkey-only handlers to passkey sessions', async () => {
    now = new Date('2027-05-10T09:00:00Z');
    const consoleOnly = withSession<object>(async () => Response.json({ ok: true }), {
      store,
      methods: ['passkey'],
    });
    const buyer = await startSession(request(), { userId, method: 'email_code' }, store);
    const refused = await consoleOnly(request(buyer.setCookie.split(';')[0]), {});
    expect(refused.status).toBe(401);
    expect(refused.headers.get('set-cookie')).toBeNull();
    const founder = await startSession(request(), { userId, method: 'passkey' }, store);
    expect((await consoleOnly(request(founder.setCookie.split(';')[0]), {})).status).toBe(200);
  });
});
