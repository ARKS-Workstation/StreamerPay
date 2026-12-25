import { googleEnvironmentSchema, twitchEnvironmentSchema } from '@sp/config';
import {
  agreeToTerms,
  closeAccount,
  createSessionStore,
  issueCreatorCode,
  migrate,
  type TransactionalQueue,
} from '@sp/db';
import {
  generateKeyEntry,
  leadToken,
  newSignInNonce,
  openSignInState,
  parseKeyring,
  sealSignInState,
  SIGN_IN_COOKIE_NAME,
  signInCodeVerifier,
  type SignInProvider,
  type SignInState,
} from '@sp/domain';
import type { GoogleAccount, GoogleSignIn, TwitchSignIn, TwitchUser } from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { creatorTermsVersion } from './lib/creator-terms';
import {
  googlePlatform,
  joinWith,
  signInProblemText,
  signInRoutes,
  twitchPlatform,
  type SignInDeps,
  type SignInPlatform,
} from './lib/sign-in';

const ORIGIN = 'https://streamerpay.example';
const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
const NOW = new Date('2027-01-10T12:00:00Z');
const SOME_ID = '01890a5d-ac96-774b-bcce-b302099a8057';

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

/** A Google that answers as told and keeps what it was asked. */
function fakeGoogle(answer: GoogleAccount | Error): GoogleSignIn & { asked: string[][] } {
  const asked: string[][] = [];
  return {
    asked,
    authorizationUrl: (state, codeVerifier) => {
      asked.push(['authorize', codeVerifier]);
      const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      url.searchParams.set('state', state);
      return url;
    },
    account: (code, codeVerifier) => {
      asked.push([code, codeVerifier]);
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
  };
}

/**
 * The two sign-in routes (plan 9.1, 10.6, P26) on a real database as the app role, with the
 * platforms faked: the start seals what `/join` carried and binds it to the browser; the callback
 * signs in only that browser, for that platform, revokes Twitch's token whatever happens after
 * the exchange, and sends every failure back to `/join` saying what happened.
 */
describe('sign-in routes (plan 9.1)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  /** The emails that were queued, by their IDs. */
  const mailed: string[] = [];
  const queue: TransactionalQueue = {
    send: (_name, { payload }) => {
      mailed.push((payload as { messageId: string }).messageId);
      return Promise.resolve('job');
    },
  };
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

  /** Whether sign-ups are open (M1a.28). */
  let open = true;
  const deps =
    (platform: SignInPlatform | null): (() => SignInDeps) =>
    () => ({
      sql: app,
      sealing,
      origin: ORIGIN,
      platform,
      signupsOpen: async () => open,
      queue: async () => queue,
      sessions: createSessionStore(app),
      clock: () => NOW,
    });
  const twitchRoutes = (twitch: TwitchSignIn | null) =>
    signInRoutes('twitch', deps(twitch && twitchPlatform(twitch)));
  const googleRoutes = (google: GoogleSignIn | null) =>
    signInRoutes('google', deps(google && googlePlatform(google)));

  /** A callback request carrying `state` and the browser's cookie. */
  function callback(
    query: Record<string, string>,
    nonce: string | null,
    provider: SignInProvider = 'twitch',
  ): Request {
    return new Request(`${ORIGIN}/auth/${provider}/callback?${new URLSearchParams(query)}`, {
      headers: nonce ? { cookie: `${SIGN_IN_COOKIE_NAME}=${nonce}` } : {},
    });
  }

  function started(
    carried: Partial<Pick<SignInState, 'leadToken' | 'ref' | 'inviterId' | 'returnTo'>> = {},
    provider: SignInProvider = 'twitch',
    expiresAt = new Date(NOW.getTime() + 600_000),
  ) {
    const nonce = newSignInNonce();
    const state = sealSignInState(sealing, {
      provider,
      nonce,
      leadToken: carried.leadToken ?? null,
      ref: carried.ref ?? null,
      inviterId: carried.inviterId ?? null,
      returnTo: carried.returnTo ?? null,
      expiresAt,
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
      avatarUrl: 'https://static-cdn.jtvnw.net/jtv_user_pictures/route.png',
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
    const response = await twitchRoutes(fakeTwitch({})).start(
      new Request(`${ORIGIN}/auth/twitch?t=${encodeURIComponent(token)}`),
    );
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.origin).toBe('https://id.twitch.tv');
    const state = location.searchParams.get('state') ?? '';
    // Sealed: the token cannot be read from it.
    expect(state).not.toContain(token);
    expect(openSignInState(sealing, state, { provider: 'twitch', now: NOW })).toMatchObject({
      leadToken: token,
      ref: null,
      inviterId: null,
    });
    const cookie = response.headers.get('set-cookie') ?? '';
    expect(cookie).toMatch(new RegExp(`^${SIGN_IN_COOKIE_NAME}=[A-Za-z0-9_-]{43}; `));
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('without Twitch credentials, says so on /join instead of failing', async () => {
    const response = await twitchRoutes(null).start(new Request(`${ORIGIN}/auth/twitch`));
    expect(response.headers.get('location')).toBe('/join?signin=unavailable&with=twitch');
  });

  it('signs the browser in, revokes the token, and clears the sign-in cookie', async () => {
    const twitch = fakeTwitch({ user: account() });
    const { nonce, state } = started();
    const response = await twitchRoutes(twitch).callback(
      callback({ code: 'c1', state, scope: 'user:read:email' }, nonce),
    );
    expect(response.headers.get('location')).toBe('/join/terms');
    const cookies = response.headers.getSetCookie();
    expect(cookies.some((c) => c.startsWith('__Host-sp_session='))).toBe(true);
    expect(cookies.some((c) => c.startsWith(`${SIGN_IN_COOKIE_NAME}=;`))).toBe(true);
    expect(twitch.revoked).toEqual(['token-for-c1']);
  });

  it('signs nobody in without the browser’s cookie, or with a state that is over or not ours', async () => {
    const twitch = fakeTwitch({ user: account() });
    const carried = { leadToken: '1.a-lead', ref: 'MAYA' };
    const begun = started(carried);
    const over = started(carried, 'twitch', new Date(NOW.getTime() - 1));
    const cases: [Request, string][] = [
      // Ours: what `/join` had put in it goes back there, so the next press still carries it.
      [callback({ code: 'c2', state: begun.state }, null), '&t=1.a-lead&ref=MAYA'],
      [callback({ code: 'c2', state: begun.state }, newSignInNonce()), '&t=1.a-lead&ref=MAYA'],
      [callback({ code: 'c2', state: over.state }, over.nonce), '&t=1.a-lead&ref=MAYA'],
      [callback({ code: 'c2', state: 'forged' }, newSignInNonce()), ''],
      [callback({ code: 'c2' }, newSignInNonce()), ''],
    ];
    for (const [request, kept] of cases) {
      const response = await twitchRoutes(twitch).callback(request);
      expect(response.headers.get('location')).toBe(`/join?signin=expired&with=twitch${kept}`);
      // The cookie may be that of a newer sign-in, still open in another tab.
      expect(response.headers.getSetCookie()).toEqual([]);
    }
    expect(twitch.exchanged).toEqual([]);
  });

  it('lets the newer of two sign-ins finish, after the older one came back first', async () => {
    const [older, newer] = [started(), started()];
    const twitch = fakeTwitch({ user: account() });
    const first = await twitchRoutes(twitch).callback(
      callback({ code: 'tab-1', state: older.state }, newer.nonce),
    );
    expect(first.headers.get('location')).toBe('/join?signin=expired&with=twitch');
    const second = await twitchRoutes(twitch).callback(
      callback({ code: 'tab-2', state: newer.state }, newer.nonce),
    );
    expect(second.headers.get('location')).toBe('/join/terms');
  });

  it('sends a creator who goes back to a finished sign-in on to their step, still signed in', async () => {
    const twitch = fakeTwitch({ user: account() });
    const { nonce, state } = started();
    const request = callback({ code: 'back-1', state }, nonce);
    const signedIn = await twitchRoutes(twitch).callback(request);
    const session = signedIn.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith('__Host-sp_session='))
      ?.split(';')[0];
    const again = await twitchRoutes(twitch).callback(
      new Request(request.url, { headers: { cookie: session ?? '' } }),
    );
    expect(again.headers.get('location')).toBe('/join/terms');
    expect(again.headers.getSetCookie()).toEqual([]);
    expect(twitch.exchanged).toEqual(['back-1']);
    // Begun on another page, it goes back there: that page knows what to show them.
    const late = started({ returnTo: 'activate' });
    const there = await twitchRoutes(twitch).callback(
      new Request(callback({ code: 'back-2', state: late.state }, null).url, {
        headers: { cookie: session ?? '' },
      }),
    );
    expect(there.headers.get('location')).toBe('/activate?signin=expired&with=twitch');
  });

  it('sends each failure back to /join with the token and code kept', async () => {
    const carried = { leadToken: null, ref: 'MAYA' };
    const cases: [TwitchSignIn, Record<string, string>, string][] = [
      [fakeTwitch({}), { error: 'access_denied' }, 'cancelled'],
      [fakeTwitch({}), { error: 'server_error' }, 'failed'],
      [fakeTwitch({}), {}, 'failed'],
      [fakeTwitch({ exchange: new Error('bad code') }), { code: 'c3' }, 'failed'],
      [fakeTwitch({ user: new Error('helix down') }), { code: 'c4' }, 'failed'],
      [fakeTwitch({ user: { ...account(), email: null } }), { code: 'c5' }, 'no_email'],
    ];
    for (const [twitch, query, problem] of cases) {
      const { nonce, state } = started(carried);
      const response = await twitchRoutes(twitch).callback(callback({ ...query, state }, nonce));
      expect(response.headers.get('location')).toBe(
        joinWith('twitch', problem as 'failed', carried),
      );
      expect(response.headers.getSetCookie().join()).not.toContain('__Host-sp_session=');
    }
    // A token that was issued is revoked even when reading the account failed.
    const failing = cases[4]?.[0] as ReturnType<typeof fakeTwitch>;
    expect(failing.revoked).toEqual(['token-for-c4']);
  });

  it('sends a channel that is another creator’s back with that reason', async () => {
    const who = account();
    const { nonce, state } = started();
    await twitchRoutes(fakeTwitch({ user: who })).callback(callback({ code: 'c6', state }, nonce));
    // Someone else's Twitch identity, claiming the same channel ID.
    await db.sql`UPDATE oauth_identities SET provider_subject = 'moved' WHERE provider_subject = ${who.id}`;
    const again = started();
    const response = await twitchRoutes(
      fakeTwitch({ user: { ...who, email: `other${n}@example.com` } }),
    ).callback(callback({ code: 'c7', state: again.state }, again.nonce));
    expect(response.headers.get('location')).toBe('/join?signin=channel_taken&with=twitch');
  });

  it('goes on to the step the creator is at: the terms until they agree to them, then the dashboard', async () => {
    const who = account();
    const signIn = async (code: string) => {
      const begun = started();
      const response = await twitchRoutes(fakeTwitch({ user: who })).callback(
        callback({ code, state: begun.state }, begun.nonce),
      );
      return response.headers.get('location');
    };
    expect(await signIn('t1')).toBe('/join/terms');
    // Leaving without agreeing changes nothing.
    expect(await signIn('t2')).toBe('/join/terms');
    const [user] = await app<{ user_id: string }[]>`
      SELECT user_id FROM oauth_identities WHERE provider_subject = ${who.id}
    `;
    const agree = (version: string) =>
      agreeToTerms(app, { userId: user?.user_id ?? '', document: 'creator', version, now: NOW });
    // An earlier version is not the one in force.
    await agree('0.0.1');
    expect(await signIn('t3')).toBe('/join/terms');
    await agree(creatorTermsVersion());
    expect(await signIn('t4')).toBe('/dashboard');
  });

  it('lets who closed their account come back to the terms, and not into one that we closed', async () => {
    const who = account();
    const signIn = async (returnTo: 'activate' | null = null) => {
      const begun = started({ returnTo });
      const response = await twitchRoutes(fakeTwitch({ user: who })).callback(
        callback({ code: 'r1', state: begun.state }, begun.nonce),
      );
      const cookies = response.headers.getSetCookie().join();
      return [response.headers.get('location'), cookies.includes('__Host-sp_session=')];
    };
    const owner = async () => {
      const [row] = await app<{ id: string; status: string }[]>`
        SELECT c.user_id AS id, c.status FROM oauth_identities i JOIN creators c USING (user_id)
        WHERE i.provider_subject = ${who.id}
      `;
      return row ?? { id: '', status: '' };
    };
    await signIn();
    const { id: userId } = await owner();
    await agreeToTerms(app, {
      ...{ userId, document: 'creator', version: creatorTermsVersion(), now: NOW },
    });
    expect(await signIn()).toEqual(['/dashboard', true]);
    await closeAccount(app, { userId, scope: 'account', now: NOW });
    // A game that asks who they are finds nobody, and that opens nothing again.
    expect(await signIn('activate')).toEqual(['/activate?signin=no_account&with=twitch', false]);
    expect((await owner()).status).toBe('closed');
    expect(await signIn()).toEqual(['/join/terms', true]);
    expect((await owner()).status).toBe('active');

    await db.sql`UPDATE users SET deleted_at = ${NOW} WHERE id = ${(await owner()).id}`;
    expect(await signIn()).toEqual(['/join?signin=closed&with=twitch', false]);
    expect(signInProblemText('closed', 'twitch')).toMatch(/^We closed .* Contact support/);
  });

  it('tells a streamer by email when an account that we did not know signs in to theirs', async () => {
    const who = account();
    const first = started();
    await twitchRoutes(fakeTwitch({ user: who })).callback(
      callback({ code: 'a1', state: first.state }, first.nonce),
    );
    expect(mailed).toEqual([]);
    const second = started({}, 'google');
    await googleRoutes(
      fakeGoogle({ subject: `g-${who.id}`, email: who.email, scopes: ['openid', 'email'] }),
    ).callback(callback({ code: 'a2', state: second.state }, second.nonce));
    expect(mailed).toHaveLength(1);
    const [message] = await app`
      SELECT recipient, template_id AS template FROM messages WHERE id = ${mailed[0] ?? ''}
    `;
    expect(message).toEqual({ recipient: who.email, template: 'account.notice' });
  });

  it('gives the page that asked for the sign-in its person back, and signs nobody up for it', async () => {
    const start = await twitchRoutes(fakeTwitch({})).start(
      new Request(`${ORIGIN}/auth/twitch?back=activate`),
    );
    const sealed = new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';
    expect(openSignInState(sealing, sealed, { provider: 'twitch', now: NOW })?.returnTo).toBe(
      'activate',
    );
    const off = await twitchRoutes(null).start(new Request(`${ORIGIN}/auth/twitch?back=activate`));
    expect(off.headers.get('location')).toBe('/activate?signin=unavailable&with=twitch');

    const back = async (who: TwitchUser, query: Record<string, string> = { code: 'b1' }) => {
      const begun = started({ returnTo: 'activate' });
      const response = await twitchRoutes(fakeTwitch({ user: who })).callback(
        callback({ ...query, state: begun.state }, begun.nonce),
      );
      const cookies = response.headers.getSetCookie().join();
      return [response.headers.get('location'), cookies.includes('__Host-sp_session=')];
    };
    // Nobody we know: they hear it, and there is no account of theirs now.
    const who = account();
    expect(await back(who)).toEqual(['/activate?signin=no_account&with=twitch', false]);
    expect(await app`SELECT 1 FROM users WHERE email_normalized = ${who.email ?? ''}`).toEqual([]);
    expect(await back(who, { error: 'access_denied' })).toEqual([
      '/activate?signin=cancelled&with=twitch',
      false,
    ]);
    // A creator goes back to it, not on with a sign-up that is not finished yet.
    const first = started();
    await twitchRoutes(fakeTwitch({ user: who })).callback(
      callback({ code: 'b2', state: first.state }, first.nonce),
    );
    expect(await back(who)).toEqual(['/activate', true]);
  });

  it('while sign-ups are closed, signs a creator in and sends anyone new back', async () => {
    const who = account();
    const first = started();
    await twitchRoutes(fakeTwitch({ user: who })).callback(
      callback({ code: 'c8', state: first.state }, first.nonce),
    );
    open = false;
    try {
      const again = started();
      const back = await twitchRoutes(fakeTwitch({ user: who })).callback(
        callback({ code: 'c9', state: again.state }, again.nonce),
      );
      expect(back.headers.get('location')).toBe('/join/terms');
      expect(back.headers.getSetCookie().join()).toContain('__Host-sp_session=');

      const stranger = started();
      const refused = await twitchRoutes(fakeTwitch({ user: account() })).callback(
        callback({ code: 'c10', state: stranger.state }, stranger.nonce),
      );
      expect(refused.headers.get('location')).toBe('/join?signin=not_open&with=twitch');
      expect(refused.headers.getSetCookie().join()).not.toContain('__Host-sp_session=');
    } finally {
      open = true;
    }
  });

  it('signs a Google account in with no channel or code yet, on one PKCE secret', async () => {
    const google = fakeGoogle({
      subject: 'g-1',
      email: 'tuber@example.com',
      scopes: ['openid', 'https://www.googleapis.com/auth/userinfo.email'],
    });
    const start = await googleRoutes(google).start(new Request(`${ORIGIN}/auth/google`));
    const nonce = /=([^;]+);/.exec(start.headers.get('set-cookie') ?? '')?.[1] ?? '';
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';
    const response = await googleRoutes(google).callback(
      callback({ code: 'g-code', state }, nonce, 'google'),
    );
    // They show which channel is theirs next (M1a.26).
    expect(response.headers.get('location')).toBe('/join/channel');
    // The verifier the code is exchanged with is the one whose hash went to Google; neither it
    // nor the nonce it is made from was in an address.
    const verifier = signInCodeVerifier(nonce);
    expect(google.asked).toEqual([
      ['authorize', verifier],
      ['g-code', verifier],
    ]);
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(start.headers.get('location')).not.toContain(nonce);
    expect(start.headers.get('location')).not.toContain(verifier);
    const [made] = await db.sql`
      SELECT u.email, c.handle, s.id IS NOT NULL AS session,
             (SELECT count(*)::int FROM channels ch WHERE ch.creator_id = c.id) AS channels,
             (SELECT count(*)::int FROM creator_codes cc WHERE cc.creator_id = c.id) AS codes
      FROM oauth_identities i
      JOIN users u ON u.id = i.user_id
      JOIN creators c ON c.user_id = u.id
      LEFT JOIN LATERAL (SELECT user_id AS id FROM sessions WHERE user_id = u.id LIMIT 1) s ON true
      WHERE i.provider = 'google' AND i.provider_subject = 'g-1'
    `;
    expect(made).toMatchObject({
      email: 'tuber@example.com',
      session: true,
      channels: 0,
      codes: 0,
    });
    expect(String(made?.handle)).not.toContain('tuber');
  });

  it('keeps one account for a person who signs in with both platforms', async () => {
    const who = account();
    const twitch = started();
    await twitchRoutes(fakeTwitch({ user: who })).callback(
      callback({ code: 'both-1', state: twitch.state }, twitch.nonce),
    );
    const withGoogle = async (code: string) => {
      const { nonce, state } = started({}, 'google');
      const response = await googleRoutes(
        fakeGoogle({ subject: 'g-both', email: who.email, scopes: ['openid'] }),
      ).callback(callback({ code, state }, nonce, 'google'));
      return response.headers.get('location');
    };
    // The first time, to their YouTube channel; they can leave it, and are not asked again.
    expect(await withGoogle('both-2')).toBe('/join/channel');
    expect(await withGoogle('both-3')).toBe('/join/terms');
    const users = await db.sql<{ provider: string; user_id: string }[]>`
      SELECT provider, user_id FROM oauth_identities
      WHERE provider_subject IN (${who.id}, 'g-both') ORDER BY provider
    `;
    expect(users.map((u) => u.provider)).toEqual(['google', 'twitch']);
    expect(new Set(users.map((u) => u.user_id)).size).toBe(1);
    // The dashboard says it once, since somebody else may be reading their emails.
    const notices = await db.sql`
      SELECT n.subject FROM account_notices n JOIN creators c ON c.id = n.creator_id
      WHERE c.user_id = ${users[0]?.user_id ?? ''}
    `;
    expect(notices.map(({ subject }) => subject as string)).toEqual([
      'A Google account signed in to yours',
    ]);
  });

  it('asks a creator whose YouTube channel we know for nothing, however new the account', async () => {
    const who = account();
    const twitch = started();
    await twitchRoutes(fakeTwitch({ user: who })).callback(
      callback({ code: 'known-1', state: twitch.state }, twitch.nonce),
    );
    await db.sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, verified_via, verified_at)
      SELECT creator_id, 'youtube', ${`UC${who.id}`}, 'description_code', ${NOW} FROM channels
      WHERE platform_channel_id = ${who.id}
    `;
    const { nonce, state } = started({}, 'google');
    const response = await googleRoutes(
      fakeGoogle({ subject: 'g-known', email: who.email, scopes: ['openid'] }),
    ).callback(callback({ code: 'known-2', state }, nonce, 'google'));
    expect(response.headers.get('location')).toBe('/join/terms');
  });

  it('refuses one platform’s state at the other’s callback', async () => {
    const google = fakeGoogle({ subject: 'g-x', email: 'x@example.com', scopes: [] });
    const { nonce, state } = started();
    const response = await googleRoutes(google).callback(
      callback({ code: 'x', state }, nonce, 'google'),
    );
    expect(response.headers.get('location')).toBe('/join?signin=expired&with=google');
    expect(google.asked).toEqual([]);
  });

  it('sends Google’s failures back to /join, naming Google', async () => {
    const carried = { leadToken: null, ref: 'MAYA' };
    const unverified = { subject: 'g-2', email: null, scopes: [] };
    const cases: [
      GoogleSignIn | null,
      Record<string, string>,
      'cancelled' | 'failed' | 'no_email' | 'unavailable',
    ][] = [
      [fakeGoogle(unverified), { error: 'access_denied' }, 'cancelled'],
      [fakeGoogle(new Error('bad token')), { code: 'g1' }, 'failed'],
      [fakeGoogle(unverified), { code: 'g2' }, 'no_email'],
      [null, { code: 'g3' }, 'unavailable'],
    ];
    for (const [google, query, problem] of cases) {
      const { nonce, state } = started(carried, 'google');
      const response = await googleRoutes(google).callback(
        callback({ ...query, state }, nonce, 'google'),
      );
      expect(response.headers.get('location')).toBe(joinWith('google', problem, carried));
      expect(response.headers.getSetCookie().join()).not.toContain('__Host-sp_session=');
      if (problem !== 'unavailable')
        expect(signInProblemText(problem, 'google')).toContain('Google');
    }
  });

  describe('with an invite (plan 12.1, T49)', () => {
    /** A creator who can invite, and their code. */
    async function inviter(name: string) {
      const email = `${name}@example.com`;
      const [made] = await db.sql<{ id: string; user_id: string }[]>`
        WITH made AS (
          INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
        )
        INSERT INTO creators (user_id, handle, invite_unlocked_at)
        SELECT id, ${name}, now() FROM made RETURNING id, user_id
      `;
      const creatorId = made?.id ?? '';
      const channel = { channelName: name, platform: 'twitch' } as const;
      const { code } = await issueCreatorCode(app, { creatorId, ...channel, now: NOW });
      const agreed = { document: 'creator', version: '1.0', now: NOW } as const;
      await agreeToTerms(app, { userId: made?.user_id ?? '', ...agreed });
      return { creatorId, code };
    }

    const PRESSED = { 'sec-fetch-site': 'same-origin' };
    const startAt = (query: string, says: Record<string, string>, platform = fakeTwitch({})) =>
      twitchRoutes(platform).start(
        new Request(`${ORIGIN}/auth/twitch?${query}`, { headers: says }),
      );
    /** What the platform was sent to give back, and the nonce the browser keeps. */
    function begun(start: Response) {
      const location = new URL(start.headers.get('location') ?? '', ORIGIN);
      const state = location.searchParams.get('state') ?? '';
      const nonce = /=([^;]+);/.exec(start.headers.get('set-cookie') ?? '')?.[1] ?? '';
      return { state, nonce, ...openSignInState(sealing, state, { provider: 'twitch', now: NOW }) };
    }
    const referrerOf = async (twitchId: string) => {
      const [row] = await app<{ id: string }[]>`
        SELECT r.referrer_creator_id AS id FROM referrals r
        JOIN channels ch ON ch.creator_id = r.referred_creator_id
        WHERE ch.platform = 'twitch' AND ch.platform_channel_id = ${twitchId}
      `;
      return row?.id ?? null;
    };

    it('takes who invited them to the platform in the sealed state, and in no cookie', async () => {
      const { creatorId, code } = await inviter('inviting_maya');
      const start = await startAt(`ref=${code.toLowerCase()}`, PRESSED);
      const { state, nonce, ref, inviterId } = begun(start);
      expect({ ref, inviterId }).toEqual({ ref: code, inviterId: creatorId });
      expect(start.headers.get('location')).not.toContain(code);
      expect(Buffer.from(state, 'base64url').toString('latin1')).not.toContain(code);
      // The one cookie is the one of every sign-in, with the nonce alone in it.
      const plain = await startAt('', PRESSED);
      const [cookie, ...more] = start.headers.getSetCookie();
      expect(more).toEqual([]);
      expect(cookie?.replace(nonce, begun(plain).nonce)).toBe(plain.headers.get('set-cookie'));
    });

    it('goes back to /join from anywhere but our own page, for either platform, with no cookie', async () => {
      const { code } = await inviter('inviting_alex');
      const token = leadToken(sealing, { leadId: SOME_ID, messageId: SOME_ID });
      const elsewhere: Record<string, string>[] = [
        { 'sec-fetch-site': 'cross-site', referer: 'https://evil.example/' },
        { 'sec-fetch-site': 'same-site' },
        // Typed, from a bookmark or from an app.
        { 'sec-fetch-site': 'none' },
        // A browser that says neither, or names another page, one that looks like ours too.
        {},
        { referer: 'https://evil.example/auth' },
        { referer: `${ORIGIN}.evil.example/join?ref=${code}` },
        { referer: `https://evil.example/${ORIGIN}/join` },
      ];
      for (const says of elsewhere) {
        const query = `t=${encodeURIComponent(token)}&ref=${code}`;
        for (const [provider, routes] of [
          ['twitch', twitchRoutes(fakeTwitch({}))],
          ['google', googleRoutes(fakeGoogle(new Error('not asked')))],
        ] as const) {
          const address = `${ORIGIN}/auth/${provider}?${query}`;
          const response = await routes.start(new Request(address, { headers: says }));
          expect(response.headers.get('location'), JSON.stringify(says)).toBe(`/join?${query}`);
          expect(response.headers.getSetCookie()).toEqual([]);
        }
        // Without an invite a sign-in starts from anywhere, as ever.
        expect(begun(await startAt('', says)).nonce).not.toBe('');
      }
      // A browser from before `Sec-Fetch-Site` names the page of ours that led here.
      const old = await startAt(`ref=${code}`, { referer: `${ORIGIN}/join/go?ref=${code}` });
      expect(begun(old).ref).toBe(code);
    });

    it('goes on without one that invites nobody, saying nothing', async () => {
      const { creatorId, code } = await inviter('inviting_sam');
      await app`UPDATE creators SET status = 'suspended' WHERE id = ${creatorId}`;
      for (const ref of [code, 'NOBODY_HAS_IT']) {
        const { ref: carried, inviterId } = begun(await startAt(`ref=${ref}`, PRESSED));
        expect({ carried, inviterId }).toEqual({ carried: null, inviterId: null });
      }
      // Nor does another page's sign-in, which makes nobody an account, take any.
      const { returnTo, ref } = begun(await startAt(`ref=${code}&back=activate`, {}));
      expect({ returnTo, ref }).toEqual({ returnTo: 'activate', ref: null });
    });

    it('records it with the new account, for who invited them and not for who has the code by then', async () => {
      const { creatorId, code } = await inviter('inviting_kim');
      const who = account();
      const twitch = fakeTwitch({ user: who });
      const { state, nonce } = begun(await startAt(`ref=${code}`, PRESSED, twitch));
      // While they are at Twitch, a founder gives the code to somebody else, who can invite too.
      const other = await inviter('inviting_other');
      const [founder] = await db.sql<{ id: string }[]>`
        INSERT INTO founders (user_id) SELECT user_id FROM creators WHERE id = ${other.creatorId}
        RETURNING user_id AS id
      `;
      await app`
        SELECT reassign_code(id, ${other.creatorId}, 'the real channel', ${founder?.id ?? ''})
        FROM creator_codes WHERE code = ${code}
      `;
      const back = await twitchRoutes(twitch).callback(callback({ code: 'i1', state }, nonce));
      expect(back.headers.get('location')).toBe('/join/terms');
      expect(await referrerOf(who.id)).toBe(creatorId);
    });

    it('records nothing for a creator who has an account, and signs them in', async () => {
      const { creatorId, code } = await inviter('inviting_lee');
      const who = account();
      const first = started();
      await twitchRoutes(fakeTwitch({ user: who })).callback(
        callback({ code: 'i2', state: first.state }, first.nonce),
      );
      const again = started({ ref: code, inviterId: creatorId });
      const back = await twitchRoutes(fakeTwitch({ user: who })).callback(
        callback({ code: 'i3', state: again.state }, again.nonce),
      );
      expect(back.headers.get('location')).toBe('/join/terms');
      expect(back.headers.getSetCookie().join()).toContain('__Host-sp_session=');
      expect(await referrerOf(who.id)).toBeNull();
    });
  });
});

describe.each([
  {
    name: 'Twitch',
    schema: twitchEnvironmentSchema,
    id: ['TWITCH_CLIENT_ID', 'abcdefghij1234'],
    secret: 'TWITCH_CLIENT_SECRET',
    origins: ['TWITCH_ID_ORIGIN', 'TWITCH_API_ORIGIN', 'IGDB_API_ORIGIN', 'TWITCH_PLAYER_ORIGIN'],
  },
  {
    name: 'Google',
    schema: googleEnvironmentSchema,
    id: ['GOOGLE_CLIENT_ID', '123456789012-abcdef0123.apps.googleusercontent.com'],
    secret: 'GOOGLE_CLIENT_SECRET',
    origins: ['GOOGLE_AUTH_ORIGIN', 'GOOGLE_TOKEN_ORIGIN'],
  },
] as const)('$name settings (plan 9.1, M1a.43)', ({ schema, id, secret, origins }) => {
  const works = (env: Record<string, string>) => schema.safeParse(env).success;
  const pair = { [id[0]]: id[1], [secret]: 'a-secret-of-twenty-chars' };

  it('are optional outside production, but come as a pair', () => {
    expect(works({ APP_ENV: 'development' })).toBe(true);
    expect(works({ APP_ENV: 'development', [id[0]]: id[1] })).toBe(false);
    expect(works({ APP_ENV: 'development', [secret]: 'a-secret-of-twenty-chars' })).toBe(false);
    expect(works({ APP_ENV: 'staging', ...pair, [origins[0]]: 'http://localhost:3150' })).toBe(
      true,
    );
  });

  it('are required in production, where sign-in can only go to the platform itself', () => {
    expect(works({ APP_ENV: 'production' })).toBe(false);
    expect(works({ APP_ENV: 'production', ...pair })).toBe(true);
    for (const origin of origins) {
      expect(works({ APP_ENV: 'production', ...pair, [origin]: 'http://localhost:3150' })).toBe(
        false,
      );
    }
  });
});
