import { ROUTE_LIMITS } from '@sp/config';
import {
  migrate,
  type CreatorPage as Creator,
  type CreatorPageVideo,
  type StoreGame,
} from '@sp/db';
import { generateKeyEntry, storeLinks, type StoreLinks } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { copyProblems } from '@sp/ui';
import type { Metadata } from 'next';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { seedStoreCreators } from './e2e/support/store-creators';
import { avatarData } from './lib/avatar';
import { codeOnPage, type CodeOnPage } from './lib/creator-page';
import { CreatorPage, type LiveStream } from './storefront/creator-page';
import { CreatorPreview } from './storefront/creator-preview';

/** A streamer's own page, `/c/<handle>` (plan 9.9, T41, design 7.3), without a browser. */

const MAYA: Creator = {
  creatorId: 'maya-id',
  handle: 'maya',
  name: 'Maya',
  code: 'MAYA',
  channels: [{ platform: 'twitch', login: 'maya', url: 'https://www.twitch.tv/maya' }],
  avatarUrl: 'https://static-cdn.jtvnw.net/jtv_user_pictures/maya.png',
  invites: true,
};
const APPLIED: CodeOnPage = { code: 'MAYA', applied: true, other: null, own: false };

const game = (over: Partial<StoreGame> = {}): StoreGame => ({
  slug: 'horror',
  title: 'The Long Dark Hall',
  status: 'announced',
  listPriceCents: 2999n,
  platforms: ['windows'],
  capsule: null,
  ...over,
});
const GAMES = [
  game(),
  game({ slug: 'cozy', title: 'Tiny Lanterns', listPriceCents: 999n }),
  game({ slug: 'szr', title: 'Apex Dunes', listPriceCents: 1299n }),
];

const render = ({
  creator = MAYA,
  games = GAMES,
  code = APPLIED,
  tag = null,
  links = storeLinks,
  stream = null,
  videos = [],
}: {
  creator?: Creator;
  games?: StoreGame[];
  code?: CodeOnPage;
  tag?: string | null;
  links?: StoreLinks;
  stream?: LiveStream | null;
  videos?: CreatorPageVideo[];
} = {}) => {
  const dates = { locale: 'en-GB', timeZone: 'UTC', now: new Date('2027-02-01T12:00:00Z') };
  return renderToStaticMarkup(
    createElement(CreatorPage, { creator, games, code, tag, links, stream, videos, dates }),
  );
};

const STREAM: LiveStream = {
  login: 'maya',
  game: { slug: 'horror', title: 'The Long Dark Hall' },
  player: 'https://player.twitch.tv/?channel=maya&parent=streamerpay.example&autoplay=true',
};
const video = (over: Partial<CreatorPageVideo> = {}): CreatorPageVideo => ({
  id: 'night-3',
  url: 'https://www.youtube.com/watch?v=night-3',
  title: 'Night three',
  game: 'The Long Dark Hall',
  publishedAt: new Date('2027-01-30T18:00:00Z'),
  ...over,
});

/** What the page says, as one line of words. */
const text = (html: string) =>
  html
    .replace(/<\/(?:p|h\d|li|button|div|section)>/g, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
const banner = (html: string) => /<section id="code".*?<\/section>/s.exec(html)?.[0] ?? '';

/**
 * `answer` in place of everything outside; returns what was asked for. The drawing unpacks itself
 * through `fetch`, from a `data:` address, which asks nobody.
 */
function outside(answer: () => Promise<Response>) {
  const real = globalThis.fetch;
  const asked = vi.fn<(url: string) => void>();
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith('data:')) return real(input, init);
    asked(url);
    return answer();
  });
  return asked;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('a streamer’s own page (plan 9.9, design 7.3)', () => {
  it('says everything in the blueprint’s order: who, where, the code, the games, the invite', () => {
    const html = render();
    const order = [
      'data-avatar',
      '<h1',
      'twitch.tv/maya',
      'applied</span>',
      'You get 10% off',
      'earns a commission',
      'id="games-title"',
      'The Long Dark Hall',
      'Tiny Lanterns',
      'Apex Dunes',
      'data-invite',
    ].map((part) => [part, html.indexOf(part)] as const);
    for (const [part, at] of order) expect(at, part).toBeGreaterThanOrEqual(0);
    const places = order.map(([, at]) => at);
    expect(places).toEqual([...places].sort((a, b) => a - b));
    expect(html.match(/<h1/g)).toHaveLength(1);
    // Before launch each card asks to notify, and no price is said (7.2).
    expect(html.match(/Notify me/g)).toHaveLength(3);
    expect(html).not.toContain('data-price=');
  });

  it('says that their code applies, and that they earn by it, in words as large (T41, 19.6)', () => {
    const said = banner(render());
    expect(text(said)).toBe(
      'Code MAYA applied You get 10% off each game once it’s out. ' +
        'Maya earns a commission when you buy with code MAYA.',
    );
    const [offer, disclosure] = [...said.matchAll(/<p class="([^"]*)"/g)].map(([, size]) => size);
    expect(offer).toBe('t-body');
    expect(disclosure).toBe(offer);
    // Theirs applies, so there is nothing to press.
    expect(said).not.toContain('<form');
  });

  it('shows the games’ prices with the code once they are on sale (T9)', () => {
    const html = render({ games: [game({ status: 'on_sale' }), ...GAMES.slice(1)] });
    expect(text(banner(html))).toContain('You get 10% off each game. Maya earns');
    expect(text(html)).toContain('$29.99');
    expect(text(html)).toContain('$26.99');
    // Without a code the list price is the price.
    const without = render({
      games: [game({ status: 'on_sale' })],
      code: { code: 'MAYA', applied: false, other: null, own: false },
    });
    expect(text(without)).toContain('$29.99');
    expect(text(without)).not.toContain('$26.99');
  });

  it('T11 leaves another streamer’s code to the buyer’s own hand', () => {
    const code = { code: 'MAYA', applied: false, other: 'ALEX', own: false };
    const said = banner(render({ code, tag: 'profile' }));
    expect(text(said)).toBe(
      'Your code is still ALEX This page has code MAYA, which takes off the same 10%. ' +
        'Maya earns a commission when you buy with code MAYA. Use MAYA instead',
    );
    expect(said).toContain('action="/code/remove"');
    // Back to this banner, through her link again.
    expect(said).toContain('name="returnTo" value="/c/maya?s=profile#code"');
    // The price is the same whoever's it is (T9).
    const onSale = render({ code, games: [game({ status: 'on_sale' })] });
    expect(text(onSale)).toContain('$26.99');
  });

  it('offers the code by hand to a visitor who came without opening the page’s address', () => {
    const said = text(
      banner(render({ code: { code: 'MAYA', applied: false, other: null, own: false } })),
    );
    expect(said).toBe(
      'Code MAYA It takes 10% off each game once it’s out. ' +
        'Maya earns a commission when you buy with code MAYA. Use code MAYA',
    );
  });

  it('AT-25 tells the streamer whose page it is what it does for viewers, with nothing to press', () => {
    const own = { code: 'MAYA', applied: false, other: null, own: true };
    const said = banner(render({ code: own }));
    expect(text(said)).toBe(
      'Your code MAYA Your viewers get 10% off each game once it’s out. ' +
        'You can’t use your own code. ' +
        'They read here that you earn a commission when they buy with it.',
    );
    expect(said).not.toContain('<form');
    // They pay the full price, or less with the code of another that goes on applying.
    const onSale = [game({ status: 'on_sale' })];
    expect(text(render({ code: own, games: onSale }))).not.toContain('$26.99');
    const beside = render({ code: { ...own, other: 'ALEX' }, games: onSale });
    expect(text(banner(beside))).toContain('You can’t use your own code, and ALEX still applies.');
    expect(text(beside)).toContain('$26.99');
    for (const words of said.split(/<[^>]+>/)) expect(copyProblems(words), words).toEqual([]);
  });

  it('leads to every game through their link, with the tag it was opened with', () => {
    const cards = (html: string) =>
      [...html.matchAll(/<a href="(\/games[^"]*)"/g)].map(([, a]) => a);
    expect(cards(render({ tag: 'profile' }))).toEqual([
      '/games/horror?code=MAYA&amp;s=profile',
      '/games/cozy?code=MAYA&amp;s=profile',
      '/games/szr?code=MAYA&amp;s=profile',
    ]);
    // Theirs even while another's applies: the game's page then asks the same question.
    expect(
      cards(render({ code: { code: 'MAYA', applied: false, other: 'ALEX', own: false } }))[0],
    ).toBe('/games/horror?code=MAYA');
  });

  it('knows only the links it is given: never the site’s name or address', () => {
    const links: StoreLinks = {
      games: '/of/all',
      game: (slug, link) => `/of/${slug}/${link?.code}`,
      creator: (handle, tag) => `/of/by/${handle}/${tag}`,
      creatorAvatar: (handle) => `/of/by/${handle}/picture`,
      creatorVideoPicture: (handle, id) => `/of/by/${handle}/video/${id}`,
      invite: (invited) => `/of/join/${invited}`,
      checkout: (slug) => `/of/${slug}/buy`,
      library: '/of/mine',
      applyCode: '/of/apply',
      removeCode: '/of/remove',
      notify: '/of/notify',
      privacy: '/of/privacy',
    };
    const code = { code: 'MAYA', applied: false, other: 'ALEX', own: false };
    const stream = { ...STREAM, player: 'https://player.example/?channel=maya' };
    const html = render({ links, code, tag: 'clip', stream, videos: [video()] });
    expect(html).not.toMatch(/streamerpay/i);
    const addresses = [
      ...html.matchAll(/ (?:href|src|action|name="returnTo" value)="([^"]+)"/g),
    ].map(([, to]) => to);
    expect(addresses).toEqual([
      // The picture twice: React asks for it ahead of its place.
      '/of/by/maya/picture',
      '/of/by/maya/picture',
      'https://www.twitch.tv/maya',
      '/of/remove',
      '/of/by/maya/clip#code',
      // The game that is on now, then all of them.
      '/of/horror/MAYA',
      '/of/horror/MAYA',
      '/of/cozy/MAYA',
      '/of/szr/MAYA',
      'https://www.youtube.com/watch?v=night-3',
      '/of/by/maya/video/night-3',
      '/of/join/MAYA',
    ]);
  });

  it('invites other streamers once she can, and says as large that she earns by it (12.7, 36.32)', () => {
    const invite = (html: string) =>
      /<section[^>]*data-invite="".*?<\/section>/s.exec(html)?.[0] ?? '';
    // By her own code, whichever one the buyer goes on with.
    const code = { code: 'MAYA_OLD', applied: true, other: null, own: false };
    const said = invite(render({ code }));
    expect(text(said)).toBe(
      'Do you stream too? ' +
        'Stream our games, get 30% of each sale after sales tax and card fees. Join via Maya ' +
        'Maya earns a referral share, paid by us.',
    );
    expect(said).toContain('<a href="/join?ref=MAYA">');
    const sizes = [...said.matchAll(/<p class="([^"]*)"/g)].map(([, size]) => size);
    expect(sizes).toEqual(['t-body', 't-body']);
    expect(invite(render({ creator: { ...MAYA, invites: false } }))).toBe('');
  });

  it('shows a letter without a picture, and links to a YouTube channel by name', () => {
    const html = render({
      creator: {
        ...MAYA,
        name: 'Älva',
        avatarUrl: null,
        channels: [
          { platform: 'youtube', login: null, url: 'https://www.youtube.com/channel/UCalva' },
        ],
      },
    });
    expect(html).not.toContain('<img');
    expect(html).toMatch(/data-avatar="letter">Ä</);
    expect(html).toContain('<a href="https://www.youtube.com/channel/UCalva"');
    expect(text(html)).toContain('YouTube channel');
    // Nothing to link to is no empty list.
    const none = render({ creator: { ...MAYA, channels: [] } });
    expect(none.slice(0, none.indexOf('id="code"'))).not.toContain('<ul');
  });

  it('writes a name as it is, and keeps its direction to itself', () => {
    const html = render({ creator: { ...MAYA, name: '<b>مايا</b>' } });
    expect(html).not.toContain('<b>');
    // The heading, the line under the code, and two in the invite.
    expect(html.match(/<bdi>&lt;b&gt;مايا&lt;\/b&gt;<\/bdi>/g)).toHaveLength(4);
  });

  it('plays their stream while they are live, once it is asked to (R8, Cookie Notice 5.3)', () => {
    const html = render({ stream: STREAM, videos: [video()], tag: 'clip' });
    const [live = ''] =
      /<section [^>]*aria-labelledby="live-title".*?<\/section>/s.exec(html) ?? [];
    expect(text(live)).toBe(
      'LIVE Maya is live Playing The Long Dark Hall on Twitch. ' +
        'The player is Twitch’s. It loads when you press “Play stream”, and can set its own cookies. ' +
        'Play stream',
    );
    // The game that is on, through their link.
    expect(live).toContain('<a href="/games/horror?code=MAYA&amp;s=clip">');
    // Nothing of Twitch's before the press, not even an address to open early.
    expect(live).not.toMatch(/twitch\.tv|iframe|preconnect/);
    expect(html).not.toContain('player.twitch.tv');
    // Between the code and the games, with the videos last (design 7.3).
    const places = ['id="code"', 'id="live-title"', 'id="games-title"', 'id="videos-title"'].map(
      (part) => html.indexOf(part),
    );
    expect(Math.min(...places)).toBeGreaterThan(0);
    expect(places).toEqual([...places].sort((a, b) => a - b));

    expect(text(render({ stream: { ...STREAM, game: null } }))).toContain(
      'LIVE Maya is live Streaming on Twitch. The player',
    );
    expect(render()).not.toMatch(/live-title|data-live-player|videos-title/);
  });

  it('shows their latest videos, each a link to YouTube with its picture from us', () => {
    const html = render({
      videos: [
        video(),
        video({ id: 'old', title: '<i>مايا</i>', publishedAt: new Date('2026-12-30T10:00:00Z') }),
        video({ id: 'bare', title: null, game: null, publishedAt: null }),
      ],
    });
    const cards = [...html.matchAll(/<a [^>]*data-video="".*?<\/a>/gs)].map(([card]) => card);
    expect(cards.map(text)).toEqual([
      'Night three The Long Dark Hall 30 Jan YouTube',
      '&lt;i&gt;مايا&lt;/i&gt; The Long Dark Hall 30 Dec 2026 YouTube',
      'Untitled video YouTube',
    ]);
    expect(cards[0]).toContain('href="https://www.youtube.com/watch?v=night-3"');
    expect(cards[0]).toMatch(/<img src="\/c\/maya\/videos\/night-3" alt="" [^>]*loading="lazy"/);
    expect(cards[1]).toContain('<bdi>&lt;i&gt;مايا&lt;/i&gt;</bdi>');
  });

  it('keeps to the copy rules in every state', () => {
    for (const code of [
      APPLIED,
      { code: 'MAYA', applied: false, other: 'ALEX', own: false },
      { code: 'MAYA', applied: false, other: null, own: false },
    ]) {
      for (const stream of [STREAM, { ...STREAM, game: null }]) {
        const videos = [video(), video({ id: 'bare', title: null })];
        for (const words of render({ code, stream, videos }).split(/<[^>]+>/)) {
          expect(copyProblems(words), words).toEqual([]);
        }
      }
    }
  });
});

describe('which code a streamer’s page speaks of (T11)', () => {
  it('is theirs when it applies, else their primary one beside the buyer’s own', () => {
    const maya = { creatorId: 'maya-id', code: 'MAYA' };
    expect(codeOnPage(maya, { code: 'MAYA', creatorId: 'maya-id' })).toEqual(APPLIED);
    // Another code of theirs applies as it is.
    expect(codeOnPage(maya, { code: 'MAYA_OLD', creatorId: 'maya-id' })).toEqual({
      ...APPLIED,
      code: 'MAYA_OLD',
    });
    expect(codeOnPage(maya, { code: 'ALEX', creatorId: 'alex-id' })).toEqual({
      code: 'MAYA',
      applied: false,
      other: 'ALEX',
      own: false,
    });
    expect(codeOnPage(maya, null)).toEqual({
      code: 'MAYA',
      applied: false,
      other: null,
      own: false,
    });
  });
});

describe('the picture a link to the page previews with (design 12.5)', () => {
  /** The drawing, as the server makes it, with nothing outside to reach. */
  const drawing = async () => {
    vi.resetModules();
    // It finds its fonts from the folder the server runs in.
    vi.spyOn(process, 'cwd').mockReturnValue(import.meta.dirname);
    vi.spyOn(console, 'error').mockReturnValue(undefined);
    const asked = outside(() => Promise.reject(new TypeError('fetch failed')));
    const { drawableText, previewResponse } = await import('./lib/preview');
    const draw = async (element: Parameters<typeof renderToStaticMarkup>[0], whole = true) => {
      const key = { page: 'test', n: (drawn += 1) };
      const response = await previewResponse(key, () =>
        Promise.resolve({ element: element as never, whole }),
      );
      return { response, png: Buffer.from(await response.arrayBuffer()) };
    };
    return { asked, drawableText, draw };
  };
  let drawn = 0;
  const preview = (over: Partial<Parameters<typeof CreatorPreview>[0]> = {}) =>
    createElement(CreatorPreview, {
      name: 'Maya',
      code: 'MAYA',
      off: '10%',
      avatar: null,
      capsule: null,
      ...over,
    });

  it('is 1200 by 630, whatever the name and the code', async () => {
    const { asked, draw } = await drawing();
    const square = `data:image/png;base64,${Buffer.from((await draw(preview())).png).toString(
      'base64',
    )}`;
    for (const over of [
      {},
      { name: 'M'.repeat(100), code: 'M'.repeat(20) },
      { name: 'Maya and the whole crew play horror games on Tuesday nights', capsule: square },
      { avatar: square },
      { avatar: square, capsule: square, name: 'ß' },
    ]) {
      const { png, response } = await draw(preview(over));
      expect(response.headers.get('content-type')).toBe('image/png');
      expect([png.readUInt32BE(16), png.readUInt32BE(20)], JSON.stringify(over.name)).toEqual([
        1200, 630,
      ]);
    }
    expect(asked).not.toHaveBeenCalled();
  });

  it('asks nobody else for letters: a name our fonts lack is never drawn', async () => {
    const { asked, drawableText, draw } = await drawing();
    const every = Array.from({ length: 0x2200 }, (_, at) => String.fromCodePoint(at)).filter(
      (letter) => drawableText(letter) === letter,
    );
    expect(every.length).toBeGreaterThan(400);
    const words = (weight: number) =>
      createElement(
        'div',
        { style: { display: 'flex', fontSize: 20, fontWeight: weight, flexWrap: 'wrap' } },
        // One element for each, so that no two of them are read as one sign.
        ...every.map((letter) => createElement('div', { key: letter }, letter)),
      );
    await draw(words(400));
    await draw(words(700));
    expect(asked).not.toHaveBeenCalled();

    // What it would do with any other.
    for (const other of ['漢', 'مايا', 'Майя', '👻', 'Maya 漢', 'x\u030C']) {
      expect(drawableText(other), other).toBeNull();
    }
    await draw(createElement('div', { style: { display: 'flex' } }, '漢'));
    expect(asked).toHaveBeenCalled();
  });

  it('has a name without its emoji, and in plain letters', async () => {
    const { drawableText } = await drawing();
    for (const [name, drawn] of [
      ['Maya on Tuesday nights 👻', 'Maya on Tuesday nights'],
      ['👩🏽‍🚀 Şeyda | Cozy 🌿 | Horror 🇸🇪', 'Şeyda | Cozy | Horror'],
      ['★ M.A.Y.A ❤️ ★', 'M.A.Y.A'],
      ['𝓜𝓪𝔂𝓪 ＰＬＡＹＳ', 'Maya PLAYS'],
      ['Maya © Plays™ – 24°', 'Maya © Plays™ – 24°'],
    ] as const) {
      expect(drawableText(name)).toBe(drawn);
    }
  });

  it('is asked for again soon when a part of it did not load', async () => {
    const { draw } = await drawing();
    expect((await draw(preview())).response.headers.get('cache-control')).toBe(
      'public, max-age=3600',
    );
    expect((await draw(preview(), false)).response.headers.get('cache-control')).toBe(
      'public, max-age=60',
    );
  });
});

describe('a channel’s picture for a drawing', () => {
  const at = (path: string) => `https://yt3.ggpht.com/${path}`;
  const answer = (body: BodyInit, type: string, status = 200) =>
    vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(body, { status, headers: { 'Content-Type': type } })),
    );

  it('is held by the drawing when it is one it can draw, and went without when it is not', async () => {
    expect(await avatarData(at('png'), answer('png', 'image/png'))).toEqual({
      data: 'data:image/png;base64,cG5n',
      loaded: true,
    });
    // There, and of a kind the drawing does not know: the letter, for good.
    expect(await avatarData(at('webp'), answer('webp', 'image/webp'))).toEqual({
      data: null,
      loaded: true,
    });
    expect(await avatarData(null)).toEqual({ data: null, loaded: true });
  });

  it('is tried again when its platform did not send it', async () => {
    const down = vi.fn<typeof fetch>(() => Promise.reject(new TypeError('fetch failed')));
    for (const fetcher of [down, answer('gone', 'image/png', 404), answer('<svg/>', 'text/html')]) {
      expect(await avatarData(at('late'), fetcher)).toEqual({ data: null, loaded: false });
    }
    const back = answer('png', 'image/png');
    expect((await avatarData(at('late'), back)).loaded).toBe(true);
    // Kept for the page and the next drawing alike.
    await avatarData(at('late'), back);
    expect(back).toHaveBeenCalledTimes(1);
  });
});

describe('the page’s addresses', () => {
  const db = useTestDatabase();
  const PICTURES = 'https://static-cdn.jtvnw.net';
  /** One pixel. */
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );

  beforeAll(async () => {
    await migrate(db.url);
    const { maya, alex } = await seedStoreCreators(db.sql, { pictures: PICTURES });
    // One whose name our fonts lack, and one who has not agreed to the terms yet.
    await db.sql`UPDATE channels SET display_name = 'アレックス' WHERE creator_id = ${alex.creatorId}`;
    const [robin] = await db.sql<{ id: string }[]>`
      WITH person AS (
        INSERT INTO users (email, email_normalized) VALUES ('robin@x.test', 'robin@x.test')
        RETURNING id
      ) INSERT INTO creators (user_id, handle) SELECT id, 'robin' FROM person RETURNING id
    `;
    await db.sql`
      INSERT INTO creator_codes (code, creator_id, is_primary) VALUES ('ROBIN', ${robin?.id ?? ''}, true)
    `;
    await db.sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, avatar_url, verified_via)
      SELECT ${robin?.id ?? ''}, platform, 'robin', 'Robin', avatar_url, verified_via
      FROM channels WHERE creator_id = ${maya.creatorId}
    `;
  }, DATABASE_HOOK_TIMEOUT_MS);

  /** Runs `check` with the routes as the server has them, and with the platform's picture host. */
  const served = async <T>(
    check: (modules: {
      avatar: (handle: string) => Promise<Response>;
      video: (handle: string, id: string) => Promise<Response>;
      preview: (handle: string) => Promise<Response>;
      metadata: (handle: string) => Promise<Metadata>;
      asked: ReturnType<typeof outside>;
    }) => Promise<T>,
  ): Promise<T> => {
    vi.resetModules();
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('PUBLIC_ORIGIN', 'https://streamerpay.example');
    vi.stubEnv('IP_HASH_KEYS', generateKeyEntry(1));
    vi.stubEnv('ACCOUNT_HASH_KEYS', generateKeyEntry(1));
    vi.stubEnv('SEALING_KEYS', generateKeyEntry(1));
    const url = new URL(db.url);
    url.searchParams.set('options', '-c role=sp_app');
    vi.stubEnv('DATABASE_URL', url.toString());
    vi.spyOn(process, 'cwd').mockReturnValue(import.meta.dirname);
    const asked = outside(() =>
      Promise.resolve(new Response(PNG, { headers: { 'Content-Type': 'image/png' } })),
    );
    const { webSql } = await import('./lib/db');
    const avatar = await import('./app/(public)/c/[handle]/avatar/route');
    const video = await import('./app/(public)/c/[handle]/videos/[video]/route');
    const preview = await import('./app/(public)/c/[handle]/preview/route');
    const page = await import('./app/(public)/c/[handle]/page');
    const params = (handle: string) => ({ params: Promise.resolve({ handle }) });
    const request = new Request('https://streamerpay.example/');
    try {
      return await check({
        avatar: (handle) => avatar.GET(request, params(handle)),
        video: (handle, id) =>
          video.GET(request, { params: Promise.resolve({ handle, video: id }) }),
        preview: (handle) => preview.GET(request, params(handle)),
        metadata: (handle) => page.generateMetadata(params(handle)),
        asked,
      });
    } finally {
      await webSql().end({ timeout: 5 });
    }
  };

  it('serve the picture and the preview of a streamer who has a page, and nobody else’s', async () => {
    await served(async ({ avatar, preview, asked }) => {
      const picture = await avatar('Maya');
      expect(picture.status).toBe(200);
      expect(Buffer.from(await picture.arrayBuffer()).equals(PNG)).toBe(true);
      expect(asked.mock.calls).toEqual([[`${PICTURES}/creators/maya.png`]]);
      expect((await preview('MAYA')).status).toBe(200);
      for (const handle of ['sam', 'robin', 'nobody', 'x', 'maya%2F..']) {
        expect((await avatar(handle)).status, handle).toBe(404);
        expect((await preview(handle)).status, handle).toBe(404);
      }
      // The picture was kept, and nothing else was ever asked for: no other host, no letters.
      expect((await preview('alex')).status).toBe(200);
      expect(asked).toHaveBeenCalledTimes(1);
    });
  });

  it('serve the pictures of the videos the page shows, and of no other', async () => {
    const [maya] = await db.sql<{ id: string }[]>`SELECT id FROM creators WHERE handle = 'maya'`;
    const add = (id: string, day: number) => db.sql`
      INSERT INTO videos (creator_id, platform, platform_channel_id, platform_video_id, title,
                          published_at, evidence)
      VALUES (${maya?.id ?? ''}, 'youtube', ${`UC${'m'.repeat(22)}`}, ${id}, ${id},
              ${new Date(Date.UTC(2027, 0, day))}, '{}')
    `;
    for (const [day, id] of ['oldest', 'older', 'newer', 'newest'].entries()) {
      await add(id, day + 1);
    }
    await served(async ({ video, asked }) => {
      const picture = await video('maya', 'newest');
      expect(picture.status).toBe(200);
      expect(picture.headers.get('content-type')).toBe('image/png');
      expect(asked.mock.calls).toEqual([['https://i.ytimg.com/vi/newest/hqdefault.jpg']]);
      // Too old for the page, unknown, somebody else's page, or no page at all.
      for (const [handle, id] of [
        ['maya', 'oldest'],
        ['maya', 'dQw4w9WgXcQ'],
        ['maya', '../../evil'],
        ['alex', 'newest'],
        ['sam', 'newest'],
      ] as const) {
        expect((await video(handle, id)).status, `${handle} ${id}`).toBe(404);
      }
      expect(asked).toHaveBeenCalledTimes(1);
    });
  });

  it('serve nothing that a founder has taken down (Creator Terms 24.5)', async () => {
    const [maya] = await db.sql<{ id: string; userId: string }[]>`
      SELECT id, user_id AS "userId" FROM creators WHERE handle = 'maya'
    `;
    const { id, userId } = maya ?? { id: '', userId: '' };
    const down = (part: string, videoId: string | null = null) => db.sql`
      INSERT INTO page_takedowns (creator_id, part, platform_video_id, reason, taken_down_by,
                                  taken_down_at)
      VALUES (${id}, ${part}, ${videoId}, 'Reported.', ${userId}, now())
    `;
    try {
      await served(async ({ avatar, video, preview, metadata, asked }) => {
        await down('video', 'newer');
        expect((await video('maya', 'newer')).status).toBe(404);
        await down('picture');
        expect((await avatar('maya')).status).toBe(404);
        // The preview is drawn with her first letter instead.
        const drawn = await preview('maya');
        expect(drawn.status).toBe(200);
        await drawn.arrayBuffer();
        expect(asked).not.toHaveBeenCalled();

        await down('page');
        expect((await preview('maya')).status).toBe(404);
        expect((await video('maya', 'newest')).status).toBe(404);
        expect(await metadata('maya')).toEqual({});
        expect(asked).not.toHaveBeenCalled();
      });
    } finally {
      await db.sql`DELETE FROM page_takedowns`;
    }
  });

  it('draw no more previews for one address than an app would ask for (3.10)', async () => {
    await db.sql`TRUNCATE rate_limit_hits`;
    // The clock stands still, so that both are in the same minute.
    vi.useFakeTimers({ toFake: ['Date'] });
    await served(async ({ preview }) => {
      const { limit } = ROUTE_LIMITS['creator.preview'].ip;
      expect((await preview('maya')).status).toBe(200);
      await db.sql`UPDATE rate_limit_hits SET count = ${limit}`;
      const refused = await preview('maya');
      expect(refused.status).toBe(429);
      expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    });
  });

  it('say who earns wherever the link is pasted, with one clean address (T41, 19.6)', async () => {
    await served(async ({ metadata }) => {
      const picture = {
        url: '/c/maya/preview',
        alt: 'Maya: code MAYA, 10% off',
        width: 1200,
        height: 630,
      };
      const description = 'Use code MAYA for 10% off any of our games. Maya earns a commission.';
      expect(await metadata('MAYA')).toMatchObject({
        title: 'Maya · StreamerPay',
        description,
        alternates: { canonical: '/c/maya' },
        openGraph: { title: 'Maya', description, url: '/c/maya', images: [picture] },
        twitter: { card: 'summary_large_image', images: [picture] },
      });
      expect(copyProblems(description)).toEqual([]);
      for (const handle of ['sam', 'robin', 'nobody']) expect(await metadata(handle)).toEqual({});
    });
  });
});
