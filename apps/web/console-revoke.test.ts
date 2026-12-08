import { randomBytes } from 'node:crypto';

import {
  createSessionStore,
  issueConsoleInvite,
  issueRecoveryLink,
  migrate,
  signInPasskey,
  type RateLimiter,
  type SessionStore,
} from '@sp/db';
import { hashSessionToken } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { consoleRoutes, type ConsoleDeps } from './lib/console';
import fixture from './test-fixtures/passkey.json';

const ORIGIN = fixture.origin;
/** A well-formed account ID nobody has. */
const NOBODY = '01900000-0000-7000-8000-000000000000';
const allowAll: RateLimiter = { check: async () => ({ allowed: true }) };

/**
 * Cutting off a lost or leaked founder credential (runbook, M0 review): revoking a passkey,
 * signing a founder out everywhere, and a recovery registration ending the founder's sessions.
 */
describe('revoking console passkeys and sessions (plan 3.4 Auth, 3.9)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  // Each test starts on its own day, after every earlier session has expired.
  let now = new Date('2027-08-01T09:00:00Z');
  const F = fixture.userId;
  let O = '';
  const key = (letter: string) => letter.repeat(43);

  const routes = () =>
    consoleRoutes((): ConsoleDeps => ({
      sql: app,
      sessions,
      limiter: allowAll,
      origin: ORIGIN,
      env: { TRUSTED_PROXY_HEADER: undefined },
      clock: () => now,
    }));
  const post = (path: string, body: unknown, cookie?: string) =>
    new Request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
  const get = (path: string, cookie?: string) =>
    new Request(`${ORIGIN}${path}`, { headers: cookie ? { cookie } : {} });
  const signIn = async (userId: string, method: 'passkey' | 'email_code' = 'passkey') =>
    `__Host-sp_session=${(await sessions.signIn({ userId, method })).token}`;
  const live = async (cookie: string) =>
    (await routes().session(get('/console/api/session', cookie))).status === 200;
  const addPasskey = (userId: string, id: string, name: string) => db.sql`
    INSERT INTO passkey_credentials (id, user_id, public_key, sign_count, transports, device_type,
                                     backed_up, name, created_at)
    VALUES (${id}, ${userId}, ${randomBytes(77)}, 0, '{internal}', 'multiDevice', true, ${name},
            ${now})
  `;
  const revoke = (userId: string, passkeyId: string, body: unknown, cookie: string) =>
    routes().revokePasskey(
      post(`/console/api/founders/${userId}/passkeys/${passkeyId}/revoke`, body, cookie),
      userId,
      passkeyId,
    );
  const signOutEverywhere = (userId: string, body: unknown, cookie: string) =>
    routes().signOutEverywhere(
      post(`/console/api/founders/${userId}/sign-out-everywhere`, body, cookie),
      userId,
    );
  const audit = (action: string) => db.sql<{ actor: string; entity: string; reason: string }[]>`
    SELECT actor, entity, reason FROM audit_log WHERE action = ${action} ORDER BY at, id
  `;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app, { clock: () => now });
    await db.sql`
      INSERT INTO users (id, email, email_normalized)
      VALUES (${F}, 'founder@example.test', 'founder@example.test')
    `;
    await issueConsoleInvite(db.sql, { email: 'founder@example.test', now });
    O = (await issueConsoleInvite(db.sql, { email: 'second.owner@example.test', now })).userId;
    await addPasskey(F, key('A'), 'Phone');
    await addPasskey(F, key('B'), 'Laptop');
    await addPasskey(O, key('C'), 'Security key');
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  it("lists an owner's passkeys, and revokes one with every session of its owner", async () => {
    now = new Date('2027-08-02T09:00:00Z');
    const owner = await signIn(O);
    const founderConsole = await signIn(F);
    const founderSite = await signIn(F, 'email_code');

    const listed = await routes().passkeys(get(`/console/api/founders/${F}/passkeys`, owner), F);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({
      passkeys: [
        { id: key('A'), name: 'Phone', createdAt: '2027-08-01T09:00:00.000Z', lastUsedAt: null },
        { id: key('B'), name: 'Laptop', createdAt: '2027-08-01T09:00:00.000Z', lastUsedAt: null },
      ],
    });
    expect(
      (await routes().passkeys(get(`/console/api/founders/${NOBODY}/passkeys`, owner), NOBODY))
        .status,
    ).toBe(404);

    expect((await revoke(F, key('A'), {}, owner)).status).toBe(400);
    const revoked = await revoke(F, key('A'), { reason: 'Phone stolen' }, owner);
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toEqual({ revoked: true, remaining: 1, sessionsEnded: 2 });
    // Another owner's sessions end; the acting owner's own stays.
    expect(revoked.headers.get('set-cookie')).toBeNull();
    expect(await live(founderConsole)).toBe(false);
    expect(await sessions.read(founderSite.split('=')[1] ?? '')).toBeNull();
    expect(await live(owner)).toBe(true);
    // The passkey can no longer sign in, and stays revoked.
    expect(await signInPasskey(app, key('A'))).toBeNull();
    expect(await audit('console.passkey.revoke')).toEqual([
      { actor: `founder:${O}`, entity: `founder:${F}`, reason: 'Phone stolen' },
    ]);

    for (const [userId, passkeyId] of [
      [F, key('A')], // already revoked
      [F, key('Z')], // unknown
      [O, key('B')], // F's passkey, named under O
      ['not-a-uuid', key('B')],
    ] as const) {
      expect((await revoke(userId, passkeyId, { reason: 'x' }, owner)).status).toBe(404);
    }
    expect(await audit('console.passkey.revoke')).toHaveLength(1);
  });

  it('refuses your own last passkey, which another owner may revoke', async () => {
    now = new Date('2027-08-03T09:00:00Z');
    const owner = await signIn(O);
    const own = await revoke(O, key('C'), { reason: 'testing' }, owner);
    expect(own.status).toBe(409);
    expect((await own.json()).error.code).toBe('last_passkey');
    expect(await live(owner)).toBe(true);

    const founder = await signIn(F);
    const other = await revoke(O, key('C'), { reason: 'Security key lost' }, founder);
    expect(other.status).toBe(200);
    expect(await other.json()).toEqual({ revoked: true, remaining: 0, sessionsEnded: 1 });
    expect(await live(owner)).toBe(false);

    // With two of your own, you may revoke one: your sessions end, this one included.
    await addPasskey(F, key('D'), 'Tablet');
    const self = await revoke(F, key('B'), { reason: 'Old laptop' }, founder);
    expect(self.status).toBe(200);
    expect(await self.json()).toEqual({ revoked: true, remaining: 1, sessionsEnded: 1 });
    expect(self.headers.get('set-cookie')).toMatch(/^__Host-sp_session=; .*Max-Age=0/);
    expect(await live(founder)).toBe(false);
  });

  it('signs a founder out everywhere, another owner or yourself', async () => {
    now = new Date('2027-08-04T09:00:00Z');
    const owner = await signIn(O);
    const founderA = await signIn(F);
    const founderB = await signIn(F);
    expect((await signOutEverywhere(F, {}, owner)).status).toBe(400);
    expect((await signOutEverywhere(NOBODY, { reason: 'x' }, owner)).status).toBe(404);
    const ended = await signOutEverywhere(F, { reason: 'Session cookie leaked' }, owner);
    expect(ended.status).toBe(200);
    expect(await ended.json()).toEqual({ signedOut: true, sessionsEnded: 2 });
    expect(ended.headers.get('set-cookie')).toBeNull();
    expect(await live(founderA)).toBe(false);
    expect(await live(founderB)).toBe(false);
    expect(await live(owner)).toBe(true);

    const mine = await signOutEverywhere(O, { reason: 'Left a laptop signed in' }, owner);
    expect(await mine.json()).toEqual({ signedOut: true, sessionsEnded: 1 });
    expect(mine.headers.get('set-cookie')).toMatch(/Max-Age=0/);
    expect(await live(owner)).toBe(false);
    expect((await audit('console.sessions.revoke_all')).map((row) => row.reason)).toEqual([
      'Session cookie leaked',
      'Left a laptop signed in',
    ]);

    // Only for a founder signed in with a passkey.
    const site = await signIn(F, 'email_code');
    for (const cookie of ['', site]) {
      expect((await signOutEverywhere(F, { reason: 'x' }, cookie)).status).toBe(401);
      expect((await revoke(F, key('D'), { reason: 'x' }, cookie)).status).toBe(401);
      expect(
        (await routes().passkeys(get(`/console/api/founders/${F}/passkeys`, cookie), F)).status,
      ).toBe(401);
    }
  });

  it("ends the founder's sessions when a passkey is registered through a recovery link", async () => {
    now = new Date('2027-08-05T09:00:00Z');
    const stolen = await signIn(F);
    const site = await signIn(F, 'email_code');
    await signIn(O);
    const link = await issueRecoveryLink(app, {
      issuerId: O,
      targetUserId: F,
      reason: 'Phone stolen',
      now,
    });
    await db.sql`
      INSERT INTO webauthn_challenges (challenge, purpose, user_id, link_token_hash, created_at, expires_at)
      VALUES (${fixture.registration.challenge}, 'registration', ${F}, ${hashSessionToken(link.token)},
              ${now}, ${new Date(now.getTime() + 300_000)})
    `;
    const registered = await routes().register(
      post('/console/api/passkeys', { link: link.token, response: fixture.registration.response }),
    );
    expect(registered.status).toBe(201);
    expect(await live(stolen)).toBe(false);
    expect(await sessions.read(site.split('=')[1] ?? '')).toBeNull();
    const fresh = (registered.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    expect(await live(fresh)).toBe(true);
  });
});
