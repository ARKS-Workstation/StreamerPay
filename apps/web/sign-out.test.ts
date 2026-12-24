import { createSessionStore, migrate, type SessionStore } from '@sp/db';
import { SESSION_COOKIE_NAME } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SIGN_OUT_PATH } from './lib/paths';
import { signOutRoute } from './lib/sign-out';

/** "Sign out" outside the console (Cookie Notice 10.3), on a real database as the app role. */
describe('signing out', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  let n = 0;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app);
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  /** Someone signed in on `count` browsers: their sessions' tokens. */
  async function signedIn(count: number): Promise<string[]> {
    n += 1;
    const email = `out${n}@example.com`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    const tokens: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const issued = await sessions.signIn({
        userId: user?.id ?? '',
        method: 'twitch',
        presentedToken: null,
      });
      tokens.push(issued.token);
    }
    return tokens;
  }
  const alive = async (tokens: readonly string[]) =>
    Promise.all(tokens.map(async (token) => (await sessions.read(token)) !== null));
  const press = (token: string | null, fields: Record<string, string> = {}) =>
    signOutRoute(() => sessions)(
      new Request(`https://streamerpay.example${SIGN_OUT_PATH}`, {
        method: 'POST',
        headers: token ? { cookie: `${SESSION_COOKIE_NAME}=${token}` } : {},
        body: new URLSearchParams(fields),
      }),
    );

  it('ends the session here, deletes its cookie and goes home; the others stay', async () => {
    const [here, phone] = await signedIn(2);
    const response = await press(here ?? '');
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.getSetCookie()).toEqual([
      expect.stringMatching(new RegExp(`^${SESSION_COOKIE_NAME}=;.*Max-Age=0`)) as string,
    ]);
    expect(await alive([here ?? '', phone ?? ''])).toEqual([false, true]);
  });

  it('ends every session of theirs, and nobody else’s, when asked', async () => {
    const [mine, other] = [await signedIn(3), await signedIn(1)];
    const response = await press(mine[0] ?? '', { everywhere: 'on' });
    expect(response.headers.get('location')).toBe('/');
    expect(await alive(mine)).toEqual([false, false, false]);
    expect(await alive(other)).toEqual([true]);
  });

  it('goes on to a page of ours, and to no other site', async () => {
    const next = async (returnTo: string) => {
      const [token] = await signedIn(1);
      return (await press(token ?? '', { returnTo })).headers.get('location');
    };
    expect(await next('/join')).toBe('/join');
    expect(await next('https://evil.example/')).toBe('/');
    expect(await next('//evil.example')).toBe('/');
  });

  it('is done for someone whose session has ended, who must sign in to end the others', async () => {
    for (const token of [null, 'gone']) {
      const response = await press(token);
      expect(response.headers.get('location')).toBe('/');
      expect(response.headers.getSetCookie()).toHaveLength(1);
      expect((await press(token, { everywhere: 'on' })).headers.get('location')).toBe('/join');
    }
  });
});
