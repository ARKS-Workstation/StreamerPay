import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { agreeToTerms, createSessionStore, migrate, type SessionStore } from '@sp/db';
import { generateKeyEntry, SESSION_COOKIE_NAME } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import type postgres from 'postgres';
import type { ReactElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * What the code of an email opens in a streamer's account: their games, and nothing of the dashboard
 * (Creator Terms 4.1, Privacy Policy 21.1). Every route and page under `/dashboard` and `/join` is
 * asked, as the web app itself loads it, so one that is added later is held to it as well.
 */

const page = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock('next/headers', () => ({
  headers: () => Promise.resolve(page.headers),
  cookies: () => Promise.resolve({ get: () => undefined }),
}));

const APP = join(import.meta.dirname, 'app');
/** Where nobody has to be signed in. */
const OPEN = [
  '(public)/join/page.tsx',
  '(public)/join/go/page.tsx',
  '(public)/join/start/route.ts',
];
const PICTURE = 'dashboard/content/videos/[video]/route.ts';
/** The buttons behind a link of ours: they answer with the page that the link opened. */
const BEHIND_A_LINK = /^dashboard\/settings\/[a-z-]+\/confirm\/route\.ts$/;
/** Their pages, which say themselves that somebody has to sign in first. */
const LINKED = ['dashboard/settings/email/page.tsx', 'dashboard/settings/payout-details/page.tsx'];

const filesOf = (name: 'page' | 'route') =>
  ['dashboard', '(public)/join']
    .flatMap((folder) =>
      readdirSync(join(APP, folder), { recursive: true, encoding: 'utf8' }).map(
        (file) => `${folder}/${file}`,
      ),
    )
    .filter((file) => new RegExp(`/${name}\\.tsx?$`).test(file) && !OPEN.includes(file))
    .sort();

const PARAMS = { game: 'horror', picture: 'panel', video: 'x' };
const BY_CODE = '/join?signin=by_code';

type Handler = (request: Request, context: { params: Promise<object> }) => Promise<Response>;
type Page = (props: { params: Promise<object>; searchParams: Promise<object> }) => Promise<unknown>;

describe('a session made with the code of an email, in a streamer’s account', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  /** The Cookie header of the same streamer, by how they signed in. */
  let byCode = '';
  let byTwitch = '';
  let userId = '';

  beforeAll(async () => {
    await migrate(db.url);
    const url = new URL(db.url);
    url.searchParams.set('options', '-c role=sp_app');
    for (const [name, value] of Object.entries({
      ...{ APP_ENV: 'test', LOG_LEVEL: 'fatal', DATABASE_URL: url.toString() },
      ...{ IP_HASH_KEYS: generateKeyEntry(1), ACCOUNT_HASH_KEYS: generateKeyEntry(1) },
      SEALING_KEYS: generateKeyEntry(1),
    })) {
      vi.stubEnv(name, value);
    }
    app = (await import('./lib/db')).webSql();
    sessions = createSessionStore(app);
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('maya@example.test', 'maya@example.test')
      RETURNING id
    `;
    userId = user?.id ?? '';
    await db.sql`
      WITH maya AS (INSERT INTO creators (user_id, handle) VALUES (${userId}, 'maya') RETURNING id)
      INSERT INTO creator_codes (creator_id, code, is_primary) SELECT id, 'MAYA', true FROM maya
    `;
    await agreeToTerms(app, { userId, document: 'creator', version: '1.0', now: new Date() });
    await db.sql`
      INSERT INTO dashboard_settings (creator_id, streamer_safe)
      SELECT id, true FROM creators WHERE user_id = ${userId}
    `;
    const signIn = async (method: 'email_code' | 'twitch') =>
      `${SESSION_COOKIE_NAME}=${(await sessions.signIn({ userId, method })).token}`;
    [byCode, byTwitch] = [await signIn('email_code'), await signIn('twitch')];
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await app.end({ timeout: 5 });
  });

  const routes = filesOf('route');
  const pages = filesOf('page');

  /** What each method of a route answers, as "GET 401"; null for one that broke further on. */
  const answers = async (file: string, cookie: string) => {
    const handlers = (await import(join(APP, file))) as Record<string, Handler | undefined>;
    const said: Record<string, string | null> = {};
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      const handler = handlers[method];
      if (!handler) continue;
      const url = `https://streamerpay.example/${file.replace(/\/route\.ts$/, '')}`;
      const send = (type: string, body: string) => {
        const what = { method, headers: { cookie, 'content-type': type } };
        const request = new Request(url, method === 'GET' ? what : { ...what, body });
        return handler(request, { params: Promise.resolve(PARAMS) }).catch(() => null);
      };
      let response = await send('application/json', '{}');
      // One that a plain form is posted to.
      if (response?.status === 415) response = await send('application/x-www-form-urlencoded', '');
      said[method] =
        response && `${response.status} ${response.headers.get('location') ?? ''}`.trim();
    }
    return said;
  };

  it('has these routes and pages to be asked', () => {
    expect(routes.length).toBeGreaterThan(15);
    expect(pages.length).toBeGreaterThan(8);
    expect(routes).toContain('dashboard/settings/export/route.ts');
    expect(routes).toContain('dashboard/settings/close/route.ts');
  });

  it.each(routes.filter((file) => !BEHIND_A_LINK.test(file)))('is refused at %s', async (file) => {
    // To whoever may not see a picture there is none.
    const refusals = ['401', `303 ${BY_CODE}`, ...(file === PICTURE ? ['404'] : [])];
    const byMethod = await answers(file, byCode);
    expect(Object.keys(byMethod)).not.toEqual([]);
    for (const [method, answer] of Object.entries(byMethod)) {
      expect(refusals, `${method} answered ${answer}`).toContain(answer);
    }
  });

  it.each(pages)('is led away from %s', async (file) => {
    const { default: Page } = (await import(join(APP, file))) as { default: Page };
    /** Where the page sends whoever opens it with `cookie`. */
    const leads = async (cookie: string): Promise<string | undefined> => {
      page.headers = new Headers({ cookie });
      const opened = Page({ params: Promise.resolve(PARAMS), searchParams: Promise.resolve({}) });
      const digest = await opened.then(
        () => '',
        (error: unknown) => (error as { digest?: string }).digest ?? '',
      );
      return digest.startsWith('NEXT_REDIRECT') ? digest.split(';')[2] : undefined;
    };
    expect(await leads(byCode)).toBe(BY_CODE);
    expect(await leads('')).toBe('/join');
  });

  it.each(LINKED)('is asked to sign in at %s, by a link of ours too', async (file) => {
    const { default: Page } = (await import(join(APP, file))) as { default: Page };
    const stateWith = async (cookie: string) => {
      page.headers = new Headers({ cookie });
      const outer = (await Page({
        params: Promise.resolve({}),
        searchParams: Promise.resolve({ t: 'x' }),
      })) as ReactElement<{ token: string }>;
      const FromLink = outer.type as (props: { token: string }) => Promise<ReactElement<object>>;
      return (await FromLink(outer.props)).props;
    };
    expect(await stateWith(byCode)).toMatchObject({ state: 'signed_out' });
    expect(await stateWith(byTwitch)).toMatchObject({ state: 'invalid' });
  });

  it('sees nothing of the dashboard’s frame, and stays hidden on their stream all the same', async () => {
    const { dashboardFrame, hidePrivate } = await import('./lib/dashboard-viewer');
    page.headers = new Headers({ cookie: byCode });
    expect(await dashboardFrame()).toMatchObject({ signedIn: false, links: null, live: null });
    expect((await hidePrivate())('maya@example.test')).toBeNull();
    page.headers = new Headers({ cookie: byTwitch });
    expect(await dashboardFrame()).toMatchObject({ signedIn: true, links: { code: 'MAYA' } });
    expect((await hidePrivate())('maya@example.test')).toBeNull();
    page.headers = new Headers();
    expect((await hidePrivate())('shown')).toBe('shown');
  });

  it('is known by its account where a page only asks who is there', async () => {
    const { creatorBehind, currentCreator, readersCode } = await import('./lib/creator');
    const [code, twitch] = [byCode, byTwitch].map((cookie) => new Headers({ cookie }));
    for (const headers of [code, twitch]) {
      expect(await creatorBehind(headers ?? new Headers())).toMatchObject({
        handle: 'maya',
        userId,
      });
      expect(await readersCode(headers ?? new Headers())).toMatchObject({ code: 'MAYA' });
    }
    expect(await currentCreator(code ?? new Headers())).toBeNull();
    expect(await currentCreator(twitch ?? new Headers())).toMatchObject({ handle: 'maya' });
    const passkey = await sessions.signIn({ userId, method: 'passkey' });
    const console = new Headers({ cookie: `${SESSION_COOKIE_NAME}=${passkey.token}` });
    expect(await currentCreator(console)).toBeNull();
  });

  // Last, since it goes through every door: the walk above proves nothing if they are all shut.
  it('is all that keeps them out: with Twitch every one of those routes goes further', async () => {
    for (const file of routes.filter((route) => !route.endsWith('settings/close/route.ts'))) {
      for (const [method, answer] of Object.entries(await answers(file, byTwitch))) {
        expect(answer, `${method} ${file}`).not.toBe('401');
        expect(answer ?? '', `${method} ${file}`).not.toMatch(/^303 \/join(\?|$)/);
      }
    }
  });
});
