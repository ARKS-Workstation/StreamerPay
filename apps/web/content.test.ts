import { migrate, type ContentItem } from '@sp/db';
import type { LinkHealth } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { copyProblems } from '@sp/ui';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ContentRows } from './dashboard-ui/content-rows';
import { YouTubeDropped } from './dashboard-ui/youtube-dropped';
import { contentRow, pageNumber, type contentRows, type RowsOf } from './lib/content';
import type { webSql } from './lib/db';

/** A creator's streams and videos on their dashboard (plan 9.4, design 7.2), without a browser. */

const CAPSULE = { file: 'games/horror/capsule.png', alt: 'A hall' };
const OF: RowsOf = {
  origin: 'https://streamerpay.example',
  code: 'MAYA',
  handle: 'maya',
  games: [
    { slug: 'horror', title: 'The Long Dark Hall', capsule: CAPSULE, onSale: true },
    { slug: 'cozy', title: 'Tiny Lanterns', capsule: null, onSale: false },
  ],
  hasPage: true,
};
const HORROR = { slug: 'horror', title: 'The Long Dark Hall' };
const VIDEO: ContentItem = {
  ...{ platform: 'youtube', id: 'dQw4w9WgXcQ', title: 'Night one', game: HORROR },
  ...{ at: new Date('2027-01-12T20:00:00Z'), live: false, link: 'working', sales: 3 },
};
const STREAM: ContentItem = { ...VIDEO, platform: 'twitch', id: '4711471147' };

describe('a row of the content list', () => {
  it('has the link that says which stream or video it was opened from (9.3)', () => {
    expect(contentRow(VIDEO, OF)).toEqual({
      ...{ platform: 'youtube', id: 'dQw4w9WgXcQ', title: 'Night one', at: VIDEO.at, live: false },
      ...{ game: 'The Long Dark Hall', link: 'working', art: null, sales: 3 },
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      picture: '/dashboard/content/videos/dQw4w9WgXcQ',
      copy: {
        what: 'link',
        value: 'https://streamerpay.example/games/horror?code=MAYA&s=dQw4w9WgXcQ',
      },
      recap: null,
    });
    // A stream has the game's picture, and nowhere to watch it once it is over.
    expect(contentRow(STREAM, OF)).toMatchObject({
      ...{ url: null, picture: null, art: CAPSULE },
      copy: { value: 'https://streamerpay.example/games/horror?code=MAYA&s=4711471147' },
    });
  });

  it('leads to the creator’s own page while it does not say which game, or that has no page', () => {
    const page = { what: 'link', value: 'https://streamerpay.example/c/maya?s=dQw4w9WgXcQ' };
    expect(contentRow({ ...VIDEO, game: null }, OF)).toMatchObject({ game: null, copy: page });
    const gone = { slug: 'gone', title: 'Not here' };
    expect(contentRow({ ...VIDEO, game: gone }, OF)).toMatchObject({
      ...{ game: 'Not here', copy: page },
    });
    // That page was taken down.
    const off = { ...OF, hasPage: false };
    expect(contentRow({ ...VIDEO, game: null }, off).copy).toBeNull();
    expect(contentRow(VIDEO, off).copy).toMatchObject({ what: 'link' });
  });

  it('counts its sales once there can be any (9.4)', () => {
    const none = { ...VIDEO, sales: 0 };
    const cozy = { slug: 'cozy', title: 'Tiny Lanterns' };
    const gone = { slug: 'gone', title: 'Not here' };
    expect(contentRow(none, OF).sales).toBe(0);
    // Its game is not out yet, or has no page any more; or none is.
    expect(contentRow({ ...none, game: cozy }, OF).sales).toBeNull();
    expect(contentRow({ ...none, game: gone }, OF).sales).toBeNull();
    expect(contentRow({ ...none, game: null }, OF).sales).toBe(0);
    const early = { ...OF, games: OF.games.map((game) => ({ ...game, onSale: false })) };
    expect(contentRow({ ...none, game: null }, early).sales).toBeNull();
    // Nobody can open a link in a Short.
    expect(contentRow({ ...none, link: 'code_only' }, OF).sales).toBeNull();
    // What was sold is said in any case.
    for (const game of [cozy, gone]) {
      expect(contentRow({ ...VIDEO, game }, OF).sales).toBe(3);
    }
    expect(contentRow({ ...VIDEO, link: 'code_only' }, early).sales).toBe(3);
  });

  it('has the code for a Short, where nobody can open a link (10.5)', () => {
    const short: ContentItem = { ...VIDEO, link: 'code_only', game: null };
    for (const of of [OF, { ...OF, hasPage: false }]) {
      expect(contentRow(short, of).copy).toEqual({ what: 'code', value: 'MAYA' });
    }
  });
});

describe('the list', () => {
  beforeAll(() => {
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('ASSETS_ORIGIN', 'https://assets.example');
  });
  afterAll(() => {
    vi.unstubAllEnvs();
  });
  const dates = { locale: 'en-US', timeZone: 'UTC', now: new Date('2027-02-01T12:00:00Z') };
  const render = (...items: ContentItem[]) =>
    renderToStaticMarkup(
      createElement(ContentRows, {
        ...{ rows: items.map((item) => contentRow(item, OF)), dates, label: 'Your content' },
      }),
    );
  /** What it says, tag by tag, without the copy button's other label. */
  const said = (html: string) =>
    html
      .replace(/<[^>]+>/g, '\n')
      .split(/\n+/)
      // "Copied" has its place in the button from the start, and is hidden until then.
      .filter((line) => line.trim() !== '' && line !== 'Copied');

  it('says of each what it was, when, and how its link is', () => {
    expect(said(render(VIDEO))).toEqual([
      ...['Night one', 'The Long Dark Hall', 'Jan 12', '3 sales', 'Link: ', 'Working'],
      'Copy link for this video',
    ]);
    expect(said(render({ ...STREAM, live: true, link: 'checking', sales: 1 }))).toEqual([
      ...['Night one', 'The Long Dark Hall', 'Live now', '1 sale', 'Link: ', 'Checking'],
      'Copy link for this stream',
    ]);
    const bare = { title: '\u202e', game: null, at: null, sales: 0 };
    expect(said(render({ ...VIDEO, ...bare }, { ...STREAM, ...bare }))).toEqual([
      ...['Untitled video', 'No sales yet', 'Link: ', 'Working', 'Copy link for this video'],
      ...['Untitled stream', 'No sales yet', 'Link: ', 'Working', 'Copy link for this stream'],
    ]);
  });

  it('says what to do where a link is missing, or is of no use', () => {
    const advice = (item: ContentItem) => said(render(item)).slice(4, -1);
    expect(advice({ ...VIDEO, link: 'missing' })).toEqual([
      'Paste your link at the top of its description. We’ll re-check automatically.',
      ...['Link: ', 'Missing'],
    ]);
    expect(advice({ ...STREAM, link: 'missing' })).toEqual([
      'Nobody has come through your link yet. Paste it in your chat and your About section.',
      ...['Link: ', 'Missing'],
    ]);
    const short = said(render({ ...VIDEO, link: 'code_only' }));
    expect(short.slice(4)).toEqual([
      'Links in Shorts can’t be opened. Say your code or show it.',
      ...['Link: ', 'Code only', 'Copy your code'],
    ]);
  });

  it('keeps to the voice of the site', () => {
    const states: LinkHealth[] = ['working', 'missing', 'checking', 'code_only'];
    const texts = states.flatMap((link) => said(render({ ...VIDEO, link }, { ...STREAM, link })));
    for (const connected of [true, false]) {
      const notice = createElement(YouTubeDropped, { youtube: { connected, dropped: true } });
      const words = said(renderToStaticMarkup(notice));
      expect(words[0]).toBe(
        connected
          ? 'One of your YouTube channels isn’t connected anymore'
          : 'Your YouTube channel isn’t connected anymore',
      );
      texts.push(...words);
    }
    for (const text of texts) expect(copyProblems(text), text).toEqual([]);
    const nothing = createElement(YouTubeDropped, { youtube: { connected: true, dropped: false } });
    expect(renderToStaticMarkup(nothing)).toBe('');
  });
});

describe('the page an address asks for', () => {
  it('is the first one unless it names another', () => {
    expect(['1', '2', '17', '9999'].map(pageNumber)).toEqual([1, 2, 17, 9999]);
    for (const raw of [undefined, '', '0', '-1', '1.5', '2e3', '10000', 'two', ['2', '3']]) {
      expect(pageNumber(raw)).toBe(1);
    }
  });
});

describe('a creator’s rows', () => {
  const db = useTestDatabase();
  let web: { contentRows: typeof contentRows; webSql: typeof webSql };

  beforeAll(async () => {
    await migrate(db.url);
    vi.stubEnv('APP_ENV', 'test');
    const url = new URL(db.url);
    url.searchParams.set('options', '-c role=sp_app');
    vi.stubEnv('DATABASE_URL', url.toString());
    vi.resetModules();
    web = { ...(await import('./lib/content')), ...(await import('./lib/db')) };
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await web?.webSql().end({ timeout: 5 });
    vi.unstubAllEnvs();
  });

  it('are read a page at a time, and lead nowhere while their page is taken down', async () => {
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('maya@example.com', 'maya@example.com')
      RETURNING id
    `;
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO creators (user_id, handle) VALUES (${user?.id ?? ''}, 'maya') RETURNING id
    `;
    const creator = { creatorId: row?.id ?? '', code: 'MAYA', handle: 'maya' };
    expect(await web.contentRows(creator, { limit: 2 })).toEqual({ rows: [], more: false });
    for (const [hour, slug] of [
      [1, 'horror'],
      [2, null],
      [3, 'cozy'],
    ] as const) {
      await db.sql`
        INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id, game_id,
                             title, started_at, ended_at, evidence, link_status)
        VALUES (${creator.creatorId}, 'twitch', '4711', ${`100${hour}`},
                (SELECT id FROM games WHERE slug = ${slug}), 'A night',
                ${new Date(Date.UTC(2027, 0, 1, hour))}, ${new Date(Date.UTC(2027, 0, 1, hour + 1))},
                '{}', 'ok')
      `;
    }
    const first = await web.contentRows(creator, { limit: 2 });
    expect(first.more).toBe(true);
    expect(first.rows.map(({ id }) => id)).toEqual(['1003', '1002']);
    expect(first.rows.map(({ copy }) => copy?.value)).toEqual([
      expect.stringMatching(/\/games\/cozy\?code=MAYA&s=1003$/),
      expect.stringMatching(/\/c\/maya\?s=1002$/),
    ]);
    const second = await web.contentRows(creator, { skip: 2, limit: 2 });
    expect(second).toMatchObject({ rows: [{ id: '1001' }], more: false });

    await db.sql`
      INSERT INTO page_takedowns (creator_id, part, reason, taken_down_by, taken_down_at)
      VALUES (${creator.creatorId}, 'page', 'A test', ${user?.id ?? ''}, now())
    `;
    const [, without] = (await web.contentRows(creator, { limit: 2 })).rows;
    expect(without?.copy).toBeNull();
  });
});
