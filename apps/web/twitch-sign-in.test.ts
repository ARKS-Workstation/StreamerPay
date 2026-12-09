import { twitchEnvironmentSchema } from '@sp/config';
import { createSessionStore, migrate } from '@sp/db';
import {
  generateKeyEntry,
  leadToken,
  newSignInNonce,
  parseKeyring,
  sealSignInState,
  SIGN_IN_COOKIE_NAME,
} from '@sp/domain';
import type { TwitchSignIn, TwitchUser } from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { joinWith, twitchRoutes, type TwitchSignInDeps } from './lib/sign-in';

const ORIGIN = 'https://streamerpay.example';
const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
const NOW = new Date('2027-01-10T12:00:00Z');

/** A Twitch that answers as told and keeps what it was asked. */
function fakeTwitch(answers: {
  user?: TwitchUser | Error;
  exchange?: Error;
}): TwitchSignIn & { revoked: string[]; exchanged: string[] } {
  const revoked: string[] = [];
  const exchanged: string[] = [];
  return {
    revoked,
    exchanged,
    authorizationUrl: (state) => {
      const url = new URL('https://id.twitch.tv/oauth2/authorize');
      url.searchParams.set('scope', 'user:read:email');
      url.searchParams.set('state', state);
      return url;
    },
    exchange: (code) => {
      exchanged.push(code);
      if (answers.exchange) return Promise.reject(answers.exchange);
      return Promise.resolve({ accessToken: `token-for-${code}`, scopes: ['user:read:email'] });
    },
    user: () => {
      const user = answers.user ?? new Error('no user');
      return user instanceof Error ? Promise.reject(user) : Promise.resolve(user);
    },
    revoke: (token) => {
      revoked.push(token);
      return Promise.resolve();
    },
  };
}

/**
 * Twitch sign-in's two routes (plan 9.1, 10.6, P26) on a real database as the app role, with
 * Twitch faked: the start seals what `/join` carried and binds it to the browser; the callback
 * signs in only that browser, revokes the token whatever happens after the exchange, and sends
 * every failure back to `/join` saying what happened.
 */
describe('Twitch sign-in routes (plan 9.1)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let n = 0;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  const deps =
    (twitch: TwitchSignIn | null): (() => TwitchSignInDeps) =>
    () => ({
      sql: app,
      sealing,
      twitch,
      sessions: createSessionStore(app),
      clock: () => NOW,
    });

  /** A callback request carrying `state` and the browser's cookie. */
  function callback(query: Record<string, string>, nonce: string | null): Request {
    return new Request(`${ORIGIN}/auth/twitch/callback?${new URLSearchParams(query)}`, {
      headers: nonce ? { cookie: `${SIGN_IN_COOKIE_NAME}=${nonce}` } : {},
    });
  }

  function started(carried: { leadToken?: string | null; ref?: string | null } = {}) {
    const nonce = newSignInNonce();
    const state = sealSignInState(sealing, {
      provider: 'twitch',
      nonce,
      leadToken: carried.leadToken ?? null,
      ref: carried.ref ?? null,
      expiresAt: new Date(NOW.getTime() + 600_000),
    });
    return { nonce, state };
  }

  const account = (): TwitchUser => {
    n += 1;
    return {
      id: String(7000 + n),
      login: `route_streamer${n}`,
      displayName: `Route${n}`,
      email: `route${n}@example.com`,
    };
  };

  it('starts at Twitch with a sealed state and the cookie that binds it to this browser', async () => {
    const [lead] = await db.sql<{ id: string }[]>`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, status)
      VALUES ('start@example.com', 'start@example.com', gen_random_uuid(), true, 'in_sequence')
      RETURNING id
    `;
    const [message] = await db.sql<{ id: string }[]>`
      INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, idempotency_key,
                            sent_at)
      VALUES ('start@example.com', ${lead?.id ?? ''}, 'sequence', 1, 'lead.e1',
              ${`sequence:${lead?.id ?? ''}:1`}, ${NOW})
      RETURNING id
    `;
    const token = leadToken(sealing, { leadId: lead?.id ?? '', messageId: message?.id ?? '' });
    const response = twitchRoutes(deps(fakeTwitch({}))).start(
      new Request(`${ORIGIN}/auth/twitch?t=${encodeURIComponent(token)}&ref=maya`),
    );
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.origin).toBe('https://id.twitch.tv');
    const state = location.searchParams.get('state') ?? '';
    // Sealed: neither the token nor the code can be read from it.
    expect(state).not.toContain('MAYA');
    expect(state).not.toContain(token);
    const cookie = response.headers.get('set-cookie') ?? '';
    expect(cookie).toMatch(new RegExp(`^${SIGN_IN_COOKIE_NAME}=[A-Za-z0-9_-]{43}; `));
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('without Twitch credentials, says so on /join instead of failing', () => {
    const response = twitchRoutes(deps(null)).start(new Request(`${ORIGIN}/auth/twitch?ref=maya`));
    expect(response.headers.get('location')).toBe('/join?signin=unavailable&ref=MAYA');
  });

  it('signs the browser in, revokes the token, and clears the sign-in cookie', async () => {
    const twitch = fakeTwitch({ user: account() });
    const { nonce, state } = started();
    const response = await twitchRoutes(deps(twitch)).callback(
      callback({ code: 'c1', state, scope: 'user:read:email' }, nonce),
    );
    expect(response.headers.get('location')).toBe('/');
    const cookies = response.headers.getSetCookie();
    expect(cookies.some((c) => c.startsWith('__Host-sp_session='))).toBe(true);
    expect(cookies.some((c) => c.startsWith(`${SIGN_IN_COOKIE_NAME}=;`))).toBe(true);
    expect(twitch.revoked).toEqual(['token-for-c1']);
  });

  it('signs nobody in without the browser’s cookie, or with a state that does not read', async () => {
    const twitch = fakeTwitch({ user: account() });
    const { state } = started({ ref: 'MAYA' });
    for (const request of [
      callback({ code: 'c2', state }, null),
      callback({ code: 'c2', state }, newSignInNonce()),
      callback({ code: 'c2', state: 'forged' }, newSignInNonce()),
    ]) {
      const response = await twitchRoutes(deps(twitch)).callback(request);
      // Nothing from an unproven state is carried back.
      expect(response.headers.get('location')).toBe('/join?signin=expired');
    }
    expect(twitch.exchanged).toEqual([]);
  });

  it('sends each failure back to /join with the token and code kept', async () => {
    const carried = { leadToken: null, ref: 'MAYA' };
    const cases: [TwitchSignIn, Record<string, string>, string][] = [
      [fakeTwitch({}), { error: 'access_denied' }, 'cancelled'],
      [fakeTwitch({}), {}, 'failed'],
      [fakeTwitch({ exchange: new Error('bad code') }), { code: 'c3' }, 'failed'],
      [fakeTwitch({ user: new Error('helix down') }), { code: 'c4' }, 'failed'],
      [fakeTwitch({ user: { ...account(), email: null } }), { code: 'c5' }, 'no_email'],
    ];
    for (const [twitch, query, problem] of cases) {
      const { nonce, state } = started(carried);
      const response = await twitchRoutes(deps(twitch)).callback(
        callback({ ...query, state }, nonce),
      );
      expect(response.headers.get('location')).toBe(joinWith(problem as 'failed', carried));
      expect(response.headers.getSetCookie().join()).not.toContain('__Host-sp_session=');
    }
    // A token that was issued is revoked even when reading the account failed.
    const failing = cases[3]?.[0] as ReturnType<typeof fakeTwitch>;
    expect(failing.revoked).toEqual(['token-for-c4']);
  });

  it('sends a channel that is another creator’s back with that reason', async () => {
    const who = account();
    const { nonce, state } = started();
    await twitchRoutes(deps(fakeTwitch({ user: who }))).callback(
      callback({ code: 'c6', state }, nonce),
    );
    // Someone else's Twitch identity, claiming the same channel ID.
    await db.sql`UPDATE oauth_identities SET provider_subject = 'moved' WHERE provider_subject = ${who.id}`;
    const again = started();
    const response = await twitchRoutes(
      deps(fakeTwitch({ user: { ...who, email: `other${n}@example.com` } })),
    ).callback(callback({ code: 'c7', state: again.state }, again.nonce));
    expect(response.headers.get('location')).toBe('/join?signin=channel_taken');
  });
});

describe('Twitch settings (plan 9.1, M1a.43)', () => {
  const parse = (env: Record<string, string>) => twitchEnvironmentSchema.safeParse(env);

  it('are optional outside production, but come as a pair', () => {
    expect(parse({ APP_ENV: 'development' }).success).toBe(true);
    expect(parse({ APP_ENV: 'development', TWITCH_CLIENT_ID: 'abcdefghij1234' }).success).toBe(
      false,
    );
    expect(
      parse({
        APP_ENV: 'staging',
        TWITCH_CLIENT_ID: 'abcdefghij1234',
        TWITCH_CLIENT_SECRET: 'a-secret-of-twenty-chars',
        TWITCH_ID_ORIGIN: 'http://localhost:3150',
      }).success,
    ).toBe(true);
  });

  it('are required in production, where sign-in can only go to Twitch itself', () => {
    expect(parse({ APP_ENV: 'production' }).success).toBe(false);
    const credentials = {
      APP_ENV: 'production',
      TWITCH_CLIENT_ID: 'abcdefghij1234',
      TWITCH_CLIENT_SECRET: 'a-secret-of-twenty-chars',
    };
    expect(parse(credentials).success).toBe(true);
    expect(parse({ ...credentials, TWITCH_API_ORIGIN: 'http://localhost:3150' }).success).toBe(
      false,
    );
  });
});
