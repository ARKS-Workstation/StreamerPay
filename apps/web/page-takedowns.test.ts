import { createSessionStore, issueConsoleInvite, migrate, type RateLimiter } from '@sp/db';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { copyProblems } from '@sp/ui';
import { StreamerSafeProvider } from '@sp/ui/components';
import postgres from 'postgres';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PageNotice, type TakenOffPage } from './dashboard-ui/page-notice';
import { pageTakedownRoutes, takenDownWords } from './lib/page-takedowns';
import { reportedHandle } from './lib/reported-handle';

const ORIGIN = 'https://streamerpay.example';
const NOW = new Date('2027-01-04T09:00:00Z');
const allowAll: RateLimiter = { check: async () => ({ allowed: true }) };

/** Taking a creator's page, its picture or a video down (Creator Terms 24.5), as the app's role. */
describe('the console’s take-down routes (plan 14.2)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let founderId = '';
  let founderCookie = '';
  let creatorCookie = '';

  const routes = () =>
    pageTakedownRoutes(() => ({
      sql: app,
      sessions: createSessionStore(app),
      limiter: allowAll,
      origin: ORIGIN,
      env: { TRUSTED_PROXY_HEADER: undefined },
      clock: () => NOW,
    }));
  const post = (body: unknown, cookie = founderCookie) =>
    new Request(`${ORIGIN}/console/api/creator-pages/take-down`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(body),
    });
  const answer = async (response: Promise<Response>) => {
    const { status, headers } = await response;
    expect(headers.get('cache-control')).toBe('no-store');
    const { error } = (await (await response).json()) as { error?: { code: string } };
    return error ? [status, error.code] : status;
  };
  const takeDown = (body: object, cookie?: string) => answer(routes().takeDown(post(body, cookie)));
  const putBack = (body: object, cookie?: string) => answer(routes().putBack(post(body, cookie)));
  const picture = { handle: 'maya', part: 'picture', videoId: null, reason: 'It is mine.' };

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    const sessions = createSessionStore(app);
    founderId = (await issueConsoleInvite(db.sql, { email: 'owner@example.test', now: NOW }))
      .userId;
    const cookie = async (id: string, method: 'passkey' | 'twitch') =>
      `__Host-sp_session=${(await sessions.signIn({ userId: id, method })).token}`;
    founderCookie = await cookie(founderId, 'passkey');
    const [maya] = await db.sql<{ user_id: string }[]>`
      WITH person AS (
        INSERT INTO users (email, email_normalized)
        VALUES ('maya@example.test', 'maya@example.test') RETURNING id
      ), creator AS (
        INSERT INTO creators (user_id, handle) SELECT id, 'maya' FROM person RETURNING id, user_id
      ), video AS (
        INSERT INTO videos (platform, platform_video_id, platform_channel_id, creator_id, game_id,
                            title, published_at, evidence)
        SELECT 'youtube', 'first_night', 'UCaaaaaaaaaaaaaaaaaaaaaa', creator.id, games.id,
               'First night', ${NOW}, '{}'
        FROM creator, games WHERE games.slug = 'horror'
      )
      SELECT user_id FROM creator
    `;
    creatorCookie = await cookie(maya?.user_id ?? '', 'twitch');
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });

  it('are for founders only, with a passkey', async () => {
    for (const cookie of ['', creatorCookie]) {
      for (const change of [takeDown, putBack]) {
        expect(await change(picture, cookie)).toEqual([401, 'unauthorized']);
      }
    }
    expect(await db.sql`SELECT 1 FROM page_takedowns`).toHaveLength(0);
  });

  it('take a part down and put it back, each time with a reason in the audit log', async () => {
    const video = { handle: 'maya', part: 'video', videoId: 'first_night', reason: 'Not hers.' };
    const page = { ...picture, part: 'page', reason: 'It pretends to be someone else.' };
    for (const change of [picture, video, page]) expect(await takeDown(change)).toBe(200);
    expect(await takeDown(picture)).toEqual([409, 'down_already']);
    expect(await putBack({ ...picture, reason: 'It is hers after all.' })).toBe(200);
    expect(await putBack(picture)).toEqual([409, 'not_down']);
    const log = await db.sql`
      SELECT actor, action, entity, before, after, reason FROM audit_log
      WHERE action LIKE 'creator_page.%' ORDER BY id
    `;
    const entry = (action: string, reason: string, about: object) => ({
      actor: `founder:${founderId}`,
      action: `creator_page.${action}`,
      entity: 'creator_page:maya',
      before: { ...about, shown: action === 'take_down' },
      after: { ...about, shown: action === 'put_back' },
      reason,
    });
    expect(log).toEqual([
      entry('take_down', 'It is mine.', { part: 'picture' }),
      entry('take_down', 'Not hers.', { part: 'video', videoId: 'first_night' }),
      entry('take_down', 'It pretends to be someone else.', { part: 'page' }),
      entry('put_back', 'It is hers after all.', { part: 'picture' }),
    ]);
  });

  it('say when there is no such page or video, and refuse what makes no sense', async () => {
    expect(await takeDown({ ...picture, handle: 'nobody' })).toEqual([404, 'unknown_page']);
    const video = { ...picture, part: 'video', videoId: 'another_one' };
    expect(await takeDown(video)).toEqual([404, 'unknown_video']);
    for (const wrong of [
      { reason: ' ' },
      { reason: 'Two\nlines' },
      { reason: 'a'.repeat(501) },
      { reason: undefined },
      { part: 'name' },
      { part: 'video' },
      { videoId: 'first_night' },
      { videoId: undefined },
      { handle: 7 },
    ]) {
      const body = { ...picture, ...wrong };
      expect({ wrong, was: await takeDown(body) }).toEqual({
        wrong,
        was: [400, 'invalid_request'],
      });
      expect(await putBack(body)).toEqual([400, 'invalid_request']);
    }
  });
});

describe('what a founder pastes from a report', () => {
  it.each([
    ['https://streamerpay.example/c/maya', 'maya'],
    ['https://streamerpay.example/c/Maya?tag=panel#code', 'maya'],
    ['streamerpay.example/c/maya/', 'maya'],
    ['/c/maya_plays/avatar', 'maya_plays'],
    ['maya', 'maya'],
    ['  @Maya ', 'maya'],
    ['', null],
    ['https://streamerpay.example/games/horror', null],
    ['https://streamerpay.example/c/', null],
    ['/c/%2e%2e', null],
    ['two words', null],
  ])('%j is the page of %j', (pasted, handle) => {
    expect(reportedHandle(pasted)).toBe(handle);
  });
});

describe('what the creator reads about it on their dashboard (Creator Terms 24.5, 28)', () => {
  const notice = (taken: TakenOffPage[] | null, safe = false) =>
    renderToStaticMarkup(
      createElement(StreamerSafeProvider, {
        initial: safe,
        children: createElement(PageNotice, { taken, contact: 'hello@streamerpay.example' }),
      }),
    );
  const taken = [
    {
      id: 'page',
      what: takenDownWords({ part: 'page', title: null }),
      day: 'Jan 4, 2027',
      why: 'Not hers.',
    },
    {
      id: 'video first',
      what: takenDownWords({ part: 'video', title: 'First night' }),
      day: 'Jan 3, 2027',
      why: 'Music.',
    },
  ];
  const words = (html: string) => html.replace(/<[^>]+>/g, '|');

  it('says what, when and why, and where to write', () => {
    const html = notice(taken);
    expect(words(html)).toContain('We took your page down on Jan 4, 2027. The reason: Not hers.');
    expect(words(html)).toContain(
      'We took the video “First night” off your page on Jan 3, 2027. The reason: Music.',
    );
    expect(html).toContain('href="mailto:hello@streamerpay.example"');
    expect(takenDownWords({ part: 'picture', title: null })).toBe(
      'We took your picture off your page',
    );
    expect(takenDownWords({ part: 'video', title: null })).toBe('We took a video off your page');
    for (const part of words(html).split('|')) expect(copyProblems(part)).toEqual([]);
  });

  it('says only that there is a note while streamer-safe mode is on', () => {
    for (const html of [notice(taken, true), notice(null), notice(null, true)]) {
      expect(html).toContain('data-page-notice="hidden"');
      for (const secret of ['Not hers', 'Music', 'First night', 'took']) {
        expect(html).not.toContain(secret);
      }
    }
  });
});
