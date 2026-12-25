import { randomBytes } from 'node:crypto';

import {
  createRateLimiter,
  createSessionStore,
  issueConsoleInvite,
  migrate,
  type RateLimiter,
  type SessionStore,
} from '@sp/db';
import { hashSessionToken, parseKeyring, rateLimitHash } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { consoleRoutes, type ConsoleDeps } from './lib/console';
import { userHandle } from './lib/passkey-check';
import { SIGN_OUT_PATH } from './lib/paths';
import { signOutRoute } from './lib/sign-out';
import fixture from './test-fixtures/passkey.json';
import { SoftPasskey, type AskedPasskey } from './test-fixtures/soft-passkey';

const ORIGIN = fixture.origin;
const allowAll: RateLimiter = { check: async () => ({ allowed: true }) };

describe('ops-console passkeys, server side (plan 3.4 Auth, 3.9)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  let now = new Date('2027-07-01T09:00:00Z');
  let inviteToken = '';
  let otherFounder = '';
  let consoleCookie = '';

  const deps = (overrides: Partial<ConsoleDeps> = {}): ConsoleDeps => ({
    sql: app,
    sessions,
    limiter: allowAll,
    origin: ORIGIN,
    env: { TRUSTED_PROXY_HEADER: 'do-connecting-ip' },
    clock: () => now,
    ...overrides,
  });
  const routes = (overrides: Partial<ConsoleDeps> = {}) => consoleRoutes(() => deps(overrides));

  const post = (path: string, body: unknown, cookie?: string) =>
    new Request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'do-connecting-ip': '203.0.113.20',
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    });
  const get = (path: string, cookie?: string) =>
    new Request(`${ORIGIN}${path}`, { headers: cookie ? { cookie } : {} });
  const cookieOf = (response: Response) =>
    (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

  /** Puts a recorded challenge (back) in place, unused, as the options endpoint would have. */
  const armChallenge = async (
    challenge: string,
    purpose: 'registration' | 'authentication',
    userId: string | null = null,
    linkTokenHash: string | null = null,
  ) => {
    await db.sql`DELETE FROM webauthn_challenges WHERE challenge = ${challenge}`;
    await db.sql`
      INSERT INTO webauthn_challenges (challenge, purpose, user_id, link_token_hash, created_at, expires_at)
      VALUES (${challenge}, ${purpose}, ${userId}, ${linkTokenHash}, ${now},
              ${new Date(now.getTime() + 300_000)})
    `;
  };

  /** As the browser does: what the founder's passkey signs goes out with the same request again. */
  const confirmed = async (
    passkey: SoftPasskey,
    body: object,
    send: (body: object) => Promise<Response>,
  ) => {
    const asked = await send(body);
    expect(asked.status).toBe(428);
    const { error } = (await asked.json()) as { error: { code: string; options: AskedPasskey } };
    expect(error.code).toBe('passkey_needed');
    return send({ ...body, passkey: passkey.answer(error.options) });
  };

  beforeAll(async () => {
    await migrate(db.url);
    // The application role, so grants and triggers are part of what is tested.
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app, { clock: () => now });
    // The founder the fixture was recorded for, invited the way the owners do it.
    await db.sql`
      INSERT INTO users (id, email, email_normalized)
      VALUES (${fixture.userId}, 'founder@example.test', 'founder@example.test')
    `;
    const invite = await issueConsoleInvite(db.sql, { email: 'founder@example.test', now });
    inviteToken = invite.token;
    const other = await issueConsoleInvite(db.sql, { email: 'second.owner@example.test', now });
    otherFounder = other.userId;
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  it('registers a recorded passkey through the invite link and signs the founder in', async () => {
    await armChallenge(
      fixture.registration.challenge,
      'registration',
      fixture.userId,
      hashSessionToken(inviteToken),
    );
    const registered = await routes().register(
      post('/console/api/passkeys', {
        link: inviteToken,
        response: fixture.registration.response,
      }),
    );
    expect(registered.status).toBe(201);
    expect(await registered.json()).toEqual({
      registered: true,
      passkeys: 1,
      needsAnotherPasskey: true,
    });
    expect(registered.headers.get('set-cookie')).toMatch(
      /^__Host-sp_session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=43200; HttpOnly; Secure; SameSite=Lax$/,
    );
    consoleCookie = cookieOf(registered);

    const [stored] = await db.sql<{ id: string; sign_count: string; transports: string[] }[]>`
      SELECT id, sign_count::text, transports FROM passkey_credentials WHERE user_id = ${fixture.userId}
    `;
    expect(stored).toEqual({
      id: fixture.registration.response.id,
      sign_count: '1',
      transports: ['internal'],
    });
    const [link] = await db.sql<{ used_at: Date | null }[]>`
      SELECT used_at FROM console_registration_links WHERE token_hash = ${hashSessionToken(inviteToken)}
    `;
    expect(link?.used_at).toEqual(now);
    const audit = await db.sql<{ action: string }[]>`
      SELECT action FROM audit_log WHERE entity = ${`founder:${fixture.userId}`} ORDER BY at, id
    `;
    expect(audit.map((row) => row.action)).toEqual(['console.invite', 'console.passkey.register']);

    // The same response again: its challenge is spent.
    const replay = await routes().register(
      post('/console/api/passkeys', { link: inviteToken, response: fixture.registration.response }),
    );
    expect(replay.status).toBe(400);
    expect((await replay.json()).error.code).toBe('challenge_unusable');
  });

  it('signs in with a recorded passkey assertion, and refuses a replay', async () => {
    now = new Date('2027-07-01T10:00:00Z');
    await armChallenge(fixture.authentication.challenge, 'authentication');
    const signedIn = await routes().signIn(
      post('/console/api/sign-in', { response: fixture.authentication.response }),
    );
    expect(signedIn.status).toBe(200);
    expect(await signedIn.json()).toEqual({
      signedIn: true,
      passkeys: 1,
      needsAnotherPasskey: true,
    });
    consoleCookie = cookieOf(signedIn);
    const [stored] = await db.sql<{ sign_count: string; last_used_at: Date }[]>`
      SELECT sign_count::text, last_used_at FROM passkey_credentials
      WHERE id = ${fixture.authentication.response.id}
    `;
    expect(stored).toEqual({ sign_count: '2', last_used_at: now });
    const [audit] = await db.sql<{ actor: string }[]>`
      SELECT actor FROM audit_log WHERE action = 'console.sign_in'
    `;
    expect(audit?.actor).toBe(`founder:${fixture.userId}`);

    // Spent challenge.
    const again = await routes().signIn(
      post('/console/api/sign-in', { response: fixture.authentication.response }),
    );
    expect((await again.json()).error.code).toBe('challenge_unusable');
    // Even with the challenge put back, the counter did not move forward: a replay or a clone.
    await armChallenge(fixture.authentication.challenge, 'authentication');
    const replayed = await routes().signIn(
      post('/console/api/sign-in', { response: fixture.authentication.response }),
    );
    expect(replayed.status).toBe(401);
    expect((await replayed.json()).error.code).toBe('passkey_refused');
  });

  it('refuses a tampered assertion, a foreign origin and a mismatched user handle', async () => {
    // Each attempt uses the second recorded sign-in (counter 3, above the stored 2), so each is
    // refused for its own flaw only; the same sign-in succeeds untouched further down.
    const response = fixture.secondAuthentication.response;
    const signature = Buffer.from(response.response.signature, 'base64url');
    signature[signature.length - 1] = (signature.at(-1) ?? 0) ^ 0xff;
    const attempts = [
      {
        name: 'tampered signature',
        response: {
          ...response,
          response: { ...response.response, signature: signature.toString('base64url') },
        },
        overrides: {},
      },
      { name: 'foreign origin', response, overrides: { origin: 'https://streamerpay.example' } },
      {
        name: 'another user handle',
        response: {
          ...response,
          response: {
            ...response.response,
            userHandle: Buffer.from(userHandle(otherFounder)).toString('base64url'),
          },
        },
        overrides: {},
      },
    ];
    for (const attempt of attempts) {
      await armChallenge(fixture.secondAuthentication.challenge, 'authentication');
      const refused = await routes(attempt.overrides).signIn(
        post('/console/api/sign-in', { response: attempt.response }),
      );
      expect({ name: attempt.name, status: refused.status }).toEqual({
        name: attempt.name,
        status: 401,
      });
      expect(refused.headers.get('set-cookie')).toBeNull();
    }
    // A real assertion from the registered passkey, but made without user verification (no PIN
    // or biometric): refused, though its counter (4) is ahead.
    await armChallenge(fixture.unverifiedAuthentication.challenge, 'authentication');
    const unverified = await routes().signIn(
      post('/console/api/sign-in', { response: fixture.unverifiedAuthentication.response }),
    );
    expect(unverified.status).toBe(401);
    // A response for a passkey nobody registered.
    await armChallenge(fixture.secondAuthentication.challenge, 'authentication');
    const unknown = await routes().signIn(
      post('/console/api/sign-in', {
        response: { ...response, id: 'A'.repeat(43), rawId: 'A'.repeat(43) },
      }),
    );
    expect(unknown.status).toBe(401);
  });

  it('refuses a used, expired or unknown link', async () => {
    const options = (link: string) =>
      routes().registrationOptions(post('/console/api/passkeys/options', { link }));
    const used = await options(inviteToken);
    expect(used.status).toBe(410);
    expect((await used.json()).error.code).toBe('link_unusable');
    expect((await options(randomBytes(32).toString('base64url'))).status).toBe(410);
    expect((await options('nonsense')).status).toBe(410);

    const fresh = await issueConsoleInvite(db.sql, { email: 'founder@example.test', now });
    const usable = await options(fresh.token);
    expect(usable.status).toBe(200);
    now = new Date(now.getTime() + 24 * 3600_000);
    const expired = await options(fresh.token);
    expect(expired.status).toBe(410);

    // A registration whose challenge came through one link cannot be finished with another.
    now = new Date('2027-07-03T09:00:00Z');
    const first = await issueConsoleInvite(db.sql, { email: 'founder@example.test', now });
    const second = await issueConsoleInvite(db.sql, { email: 'founder@example.test', now });
    await armChallenge(
      fixture.registration.challenge,
      'registration',
      fixture.userId,
      hashSessionToken(first.token),
    );
    const mismatched = await routes().register(
      post('/console/api/passkeys', {
        link: second.token,
        response: fixture.registration.response,
      }),
    );
    expect(mismatched.status).toBe(410);
  });

  it('answers console routes with 401 unless signed in with a passkey', async () => {
    const buyer = await sessions.signIn({ userId: fixture.userId, method: 'email_code' });
    const buyerCookie = `__Host-sp_session=${buyer.token}`;
    for (const cookie of [undefined, buyerCookie, '__Host-sp_session=junk']) {
      expect((await routes().session(get('/console/api/session', cookie))).status).toBe(401);
      const recovery = await routes().recoveryLink(
        post(`/console/api/founders/${otherFounder}/recovery-link`, { reason: 'test' }, cookie),
        otherFounder,
      );
      expect(recovery.status).toBe(401);
      const options = await routes().registrationOptions(
        post('/console/api/passkeys/options', {}, cookie),
      );
      expect(options.status).toBe(401);
    }
    // The passkey session from the earlier sign-in works until it has been idle 30 minutes.
    now = new Date('2027-07-01T10:20:00Z');
    expect((await routes().session(get('/console/api/session', consoleCookie))).status).toBe(200);
    now = new Date('2027-07-03T09:00:00Z');
    expect((await routes().session(get('/console/api/session', consoleCookie))).status).toBe(401);
  });

  it('issues an audited recovery link for another owner, which works once', async () => {
    now = new Date('2027-07-04T09:00:00Z');
    // The second recorded sign-in, with the authenticator's counter at 3.
    await armChallenge(fixture.secondAuthentication.challenge, 'authentication');
    const signedIn = await routes().signIn(
      post('/console/api/sign-in', { response: fixture.secondAuthentication.response }),
    );
    expect(signedIn.status).toBe(200);
    const cookie = cookieOf(signedIn);

    const me = await routes().session(get('/console/api/session', cookie));
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      userId: fixture.userId,
      email: 'founder@example.test',
      passkeys: 1,
      needsAnotherPasskey: true,
    });

    // Another passkey of theirs, which can sign what is asked for here.
    const mine = await new SoftPasskey(fixture.userId, ORIGIN).register(app, now);
    const recover = (target: string, body: unknown) =>
      routes().recoveryLink(
        post(`/console/api/founders/${target}/recovery-link`, body, cookie),
        target,
      );
    const sure = (target: string, reason: string) =>
      confirmed(mine, { reason }, (body) => recover(target, body));
    expect((await recover(otherFounder, {})).status).toBe(400);
    expect((await recover(otherFounder, { reason: 'lost\u0000phone' })).status).toBe(400);
    expect((await sure(fixture.userId, 'myself')).status).toBe(404);
    expect((await recover('not-a-uuid', { reason: 'x' })).status).toBe(404);
    const issued = await sure(otherFounder, 'Phone lost on a trip');
    expect(issued.status).toBe(201);
    expect(issued.headers.get('cache-control')).toBe('no-store');
    const { url, expiresAt } = (await issued.json()) as { url: string; expiresAt: string };
    expect(expiresAt).toBe('2027-07-05T09:00:00.000Z');
    const token = /\/console\/register#([A-Za-z0-9_-]{43})$/.exec(url)?.[1] ?? '';
    expect(url.startsWith(`${ORIGIN}/console/register#`)).toBe(true);
    const [audit] = await db.sql<{ actor: string; reason: string }[]>`
      SELECT actor, reason FROM audit_log WHERE action = 'console.recovery_link.issue'
    `;
    expect(audit).toEqual({
      actor: `founder:${fixture.userId}`,
      reason: 'Phone lost on a trip',
    });

    // The link starts a registration for the other owner, with the right options.
    const options = await routes().registrationOptions(
      post('/console/api/passkeys/options', { link: token }),
    );
    expect(options.status).toBe(200);
    const body = (await options.json()) as {
      challenge: string;
      rp: { id: string };
      user: { id: string; name: string };
      authenticatorSelection: { residentKey: string; userVerification: string };
      attestation: string;
    };
    expect(body.rp.id).toBe('localhost');
    expect(body.user.id).toBe(Buffer.from(userHandle(otherFounder)).toString('base64url'));
    expect(body.user.name).toBe('second.owner@example.test');
    expect(body.authenticatorSelection).toMatchObject({
      residentKey: 'required',
      userVerification: 'required',
    });
    expect(body.attestation).toBe('none');
    const [challenge] = await db.sql<{ user_id: string; link_token_hash: string }[]>`
      SELECT user_id, link_token_hash FROM webauthn_challenges WHERE challenge = ${body.challenge}
    `;
    expect(challenge).toEqual({ user_id: otherFounder, link_token_hash: hashSessionToken(token) });

    // Signed in, a founder can start adding another passkey; those they have are excluded.
    const second = await confirmed(mine, {}, (body) =>
      routes().registrationOptions(post('/console/api/passkeys/options', body, cookie)),
    );
    expect(second.status).toBe(200);
    const { excludeCredentials } = (await second.json()) as {
      excludeCredentials: { id: string }[];
    };
    expect(excludeCredentials.map(({ id }) => id).sort()).toEqual(
      [fixture.registration.response.id, mine.id].sort(),
    );

    // Sign-out ends the console session.
    const out = await signOutRoute(() => sessions)(
      new Request(`${ORIGIN}${SIGN_OUT_PATH}`, {
        method: 'POST',
        headers: { cookie },
        body: new URLSearchParams({ returnTo: '/console/sign-in' }),
      }),
    );
    expect(out.headers.get('location')).toBe('/console/sign-in');
    expect(out.headers.get('set-cookie')).toMatch(/Max-Age=0/);
    expect((await routes().session(get('/console/api/session', cookie))).status).toBe(401);
  });

  // Somebody finds a founder's console signed in, or has their session cookie.
  it('lets nobody in with a session alone, for good or for another owner', async () => {
    now = new Date('2027-07-05T09:00:00Z');
    const { token } = await sessions.signIn({ userId: fixture.userId, method: 'passkey' });
    const cookie = `__Host-sp_session=${token}`;
    const count = async (table: string) =>
      (await db.sql`SELECT count(*)::int AS n FROM ${db.sql(table)}`)[0]?.n as number;
    const before = [await count('passkey_credentials'), await count('console_registration_links')];
    const options = (body: object) =>
      routes().registrationOptions(post('/console/api/passkeys/options', body, cookie));
    const recover = (body: object) =>
      routes().recoveryLink(
        post(`/console/api/founders/${otherFounder}/recovery-link`, body, cookie),
        otherFounder,
      );

    // A passkey of their own is none of the founder's, and one of another owner is not this one's.
    const stranger = new SoftPasskey(fixture.userId, ORIGIN);
    const other = await new SoftPasskey(otherFounder, ORIGIN).register(app, now);
    for (const passkey of [stranger, other]) {
      expect((await confirmed(passkey, {}, options)).status).toBe(403);
      expect((await confirmed(passkey, { reason: 'Lost it' }, recover)).status).toBe(403);
    }
    // Nor does what the founder signed for one thing do for another.
    const mine = await new SoftPasskey(fixture.userId, ORIGIN).register(app, now);
    const asked = (await (await options({})).json()) as { error: { options: AskedPasskey } };
    const elsewhere = { reason: 'Lost it', passkey: mine.answer(asked.error.options) };
    expect((await recover(elsewhere)).status).toBe(400);

    // The registration that such a session could still send has no challenge of ours to answer.
    await armChallenge(fixture.registration.challenge, 'authentication');
    const register = await routes().register(
      post('/console/api/passkeys', { response: fixture.registration.response }, cookie),
    );
    expect(register.status).toBe(400);
    // The two that this test itself put there, and nothing else.
    expect([await count('passkey_credentials'), await count('console_registration_links')]).toEqual(
      [(before[0] ?? 0) + 2, before[1]],
    );
  });

  it('issues one-time sign-in challenges, and limits attempts per address', async () => {
    const options = await routes().signInOptions(post('/console/api/sign-in/options', {}));
    const body = (await options.json()) as {
      challenge: string;
      userVerification: string;
      rpId: string;
    };
    expect(body).toMatchObject({ userVerification: 'required', rpId: 'localhost' });
    const [row] = await db.sql<{ purpose: string; user_id: string | null }[]>`
      SELECT purpose, user_id FROM webauthn_challenges WHERE challenge = ${body.challenge}
    `;
    expect(row).toEqual({ purpose: 'authentication', user_id: null });

    const keyring = parseKeyring(
      `1:${randomBytes(32).toString('base64')}`,
      { min: 32, max: 64 },
      'IP_HASH_KEYS',
    );
    const limiter = createRateLimiter(app, (scope, value) => rateLimitHash(keyring, scope, value));
    const limited = routes({ limiter });
    for (let i = 0; i < 30; i += 1) {
      expect((await limited.signInOptions(post('/console/api/sign-in/options', {}))).status).toBe(
        200,
      );
    }
    const refused = await limited.signIn(post('/console/api/sign-in', {}));
    expect(refused.status).toBe(429);
  });

  it('refuses bodies that are not small JSON', async () => {
    const wrongType = await routes().signIn(
      new Request(`${ORIGIN}/console/api/sign-in`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'response=x',
      }),
    );
    expect(wrongType.status).toBe(415);
    const huge = await routes().signIn(
      post('/console/api/sign-in', { padding: 'x'.repeat(70_000) }),
    );
    expect(huge.status).toBe(413);
    const malformed = await routes().signIn(post('/console/api/sign-in', { response: { id: 1 } }));
    expect(malformed.status).toBe(400);
    // A passkey name with a control character is refused before anything is used up.
    const named = await routes().register(
      post('/console/api/passkeys', {
        name: 'Yubi\u0000key',
        response: fixture.registration.response,
      }),
    );
    expect(named.status).toBe(400);
    expect((await named.json()).error.code).toBe('invalid_request');
  });
});
