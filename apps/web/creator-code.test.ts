import { gameTerms } from '@sp/config';
import { migrate, type RateLimiter, type StoreGamePage } from '@sp/db';
import {
  CODE_COOKIE_NAME,
  readCodeCookie,
  serializeCodeCookie,
  storeLinks,
  type AppliedCode,
} from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { copyProblems } from '@sp/ui';
import { NextRequest } from 'next/server';
import postgres from 'postgres';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  codeRoutes,
  currentCode,
  followCodeLink,
  opensPage,
  pageCode,
  type PageCode,
} from './lib/creator-code';
import { GamePage } from './storefront/game-page';
import { storePrice } from './storefront/price';

/** Creator codes in the store (plan 6.1 step 1, 6.2, T9 to T11), on a real database. */

const ORIGIN = 'https://streamerpay.example';
/** What a browser says when a person opens a page. */
const OPENING = { 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate', accept: 'text/html' };

const link = (code: string, tag: string | null = null): AppliedCode => ({
  code,
  source: 'link',
  tag,
});
const typed = (code: string): AppliedCode => ({ code, source: 'typed', tag: null });
/** The Cookie header of a browser that holds `applied`. */
const holding = (applied: AppliedCode | null): Record<string, string> =>
  applied ? { cookie: serializeCodeCookie(applied, null).split(';')[0] ?? '' } : {};

describe('creator codes in the store', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    const people = [
      ['maya', 'active', ['MAYA', 'MAYA_OLD']],
      ['alex', 'active', ['ALEX']],
      ['sam', 'suspended', ['SAM']],
    ] as const;
    for (const [handle, status, codes] of people) {
      const [user] = await db.sql<{ id: string }[]>`
        INSERT INTO users (email, email_normalized)
        VALUES (${`${handle}@example.com`}, ${`${handle}@example.com`}) RETURNING id
      `;
      const [creator] = await db.sql<{ id: string }[]>`
        INSERT INTO creators (user_id, handle, status)
        VALUES (${user?.id ?? ''}, ${handle}, ${status}) RETURNING id
      `;
      for (const [at, code] of codes.entries()) {
        await db.sql`
          INSERT INTO creator_codes (code, creator_id, is_primary)
          VALUES (${code}, ${creator?.id ?? ''}, ${at === 0})
        `;
      }
    }
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  describe('a streamer’s link (T10, T11)', () => {
    const follow = (
      path: string,
      held: AppliedCode | null = null,
      headers: Record<string, string> = OPENING,
      method = 'GET',
    ) =>
      followCodeLink(
        new Request(`${ORIGIN}${path}`, { method, headers: { ...headers, ...holding(held) } }),
        () => app,
      );
    /** What following the link applies: null when the browser goes on as it was. */
    const open = async (...args: Parameters<typeof follow>) =>
      (await follow(...args))?.applied ?? null;

    it('applies its code, however it is written, with its tag', async () => {
      expect(await open('/games/horror?code=MAYA')).toEqual(link('MAYA'));
      expect(await open('/games/szr?code=maya&s=video-12')).toEqual(link('MAYA', 'video-12'));
      expect(await open('/games/Cozy/?code=Maya_Old')).toEqual(link('MAYA_OLD'));
      // A tag that could not be ours is dropped; the code still applies.
      expect(await open('/games/szr?code=MAYA&s=a%20b')).toEqual(link('MAYA'));
    });

    it('applies nothing for a code that can’t be used: unknown, suspended, malformed or repeated', async () => {
      for (const query of [
        'code=NOBODY',
        'code=SAM',
        'code=',
        'code=%3Cb%3E',
        'code=MAYA&code=ALEX',
      ]) {
        expect(await follow(`/games/horror?${query}`), query).toBeNull();
        // And it never takes away a code that can.
        expect(await follow(`/games/horror?${query}`, link('MAYA')), query).toBeNull();
      }
    });

    it('works on a game’s page and the streamer’s own, and nowhere else', async () => {
      for (const path of ['/', '/games', '/games/horror/preview', '/join', '/games/horror']) {
        expect(
          await follow(path === '/games/horror' ? path : `${path}?code=MAYA`),
          path,
        ).toBeNull();
      }
      // Theirs applies their primary code, and only that (9.9).
      expect(await open('/c/maya?s=profile&code=ALEX')).toEqual(link('MAYA', 'profile'));
      expect(await open('/c/maya', link('ALEX'))).toBeNull();
      for (const path of ['/c/sam', '/c/nobody', '/c/maya/card']) {
        expect(await follow(path), path).toBeNull();
      }
    });

    it('needs somebody opening the page: no script, frame, picture, router or post', async () => {
      const path = '/games/horror?code=MAYA';
      for (const destination of ['empty', 'iframe', 'image', 'script']) {
        expect(await follow(path, null, { ...OPENING, 'sec-fetch-dest': destination })).toBeNull();
      }
      expect(await follow(path, null, OPENING, 'HEAD')).toBeNull();
      expect(await follow(path, null, OPENING, 'POST')).toBeNull();
      // Browsers from before Fetch Metadata say only that they want a page.
      expect(await open(path, null, { accept: 'text/html,*/*' })).toEqual(link('MAYA'));
      expect(await follow(path, null, { accept: '*/*' })).toBeNull();
      expect(opensPage(new Request(ORIGIN))).toBe(false);
    });

    it('T11 keeps a code from a link when another streamer’s link is opened', async () => {
      // The visit is still Alex's (9.3); the browser goes on with Maya's code.
      expect(await follow('/games/horror?code=ALEX&s=x', link('MAYA', 'intro'))).toEqual({
        code: { id: expect.any(String), code: 'ALEX', creatorId: expect.any(String) },
        tag: 'x',
        gameSlug: 'horror',
        applied: null,
      });
    });

    it('takes the place of a typed code, and of one that can no longer be used', async () => {
      expect(await open('/games/horror?code=ALEX', typed('MAYA'))).toEqual(link('ALEX'));
      expect(await open('/games/horror?code=ALEX', link('SAM'))).toEqual(link('ALEX'));
      expect(await open('/games/horror?code=ALEX', link('NOBODY'))).toEqual(link('ALEX'));
    });

    it('takes the newest link of the same streamer: its tag, or their other code', async () => {
      expect(await open('/games/horror?code=MAYA&s=two', link('MAYA', 'one'))).toEqual(
        link('MAYA', 'two'),
      );
      expect(await open('/games/horror?code=MAYA', link('MAYA', 'one'))).toEqual(link('MAYA'));
      expect(await open('/games/horror?code=MAYA_OLD', link('MAYA'))).toEqual(link('MAYA_OLD'));
    });
  });

  describe('the landing’s own answer (plan 6.1 step 1)', () => {
    const land = async (path: string, headers: Record<string, string> = {}) => {
      vi.stubEnv('APP_ENV', 'test');
      vi.stubEnv('DATABASE_URL', db.url);
      const { proxy } = await import('./proxy');
      const { webSql } = await import('./lib/db');
      const response = await proxy(
        new NextRequest(`${ORIGIN}${path}`, { headers: { ...OPENING, ...headers } }),
      );
      await webSql().end();
      return response;
    };

    it('sets the cookie at once and hands the page the code, with no redirect', async () => {
      const response = await land('/games/horror?code=maya&s=intro', { cookie: 'sp_theme=dark' });
      expect(response.headers.get('x-middleware-next')).toBe('1');
      expect(response.headers.get('location')).toBeNull();
      expect(response.headers.getSetCookie()).toEqual([
        `${CODE_COOKIE_NAME}=MAYA.intro; Path=/; HttpOnly; Secure; SameSite=Lax`,
      ]);
      // What the page will read as its Cookie header.
      const seen = response.headers.get('x-middleware-request-cookie');
      expect(seen).toContain('sp_theme=dark');
      expect(readCodeCookie(seen)).toEqual(link('MAYA', 'intro'));
    });

    it('sets nothing when nothing changes', async () => {
      const kept = await land('/games/horror?code=ALEX', holding(link('MAYA')));
      expect(kept.headers.getSetCookie()).toEqual([]);
      expect(readCodeCookie(kept.headers.get('x-middleware-request-cookie'))).toEqual(link('MAYA'));
      expect((await land('/games/horror')).headers.getSetCookie()).toEqual([]);
    });

    it('still opens the page when the code can’t be looked up', async () => {
      vi.stubEnv('APP_ENV', 'test');
      vi.stubEnv('LOG_LEVEL', 'fatal');
      vi.stubEnv('DATABASE_URL', 'postgres://nobody@127.0.0.1:1/none');
      const { proxy } = await import('./proxy');
      const response = await proxy(
        new NextRequest(`${ORIGIN}/games/horror?code=MAYA`, { headers: OPENING }),
      );
      expect(response.headers.get('x-middleware-next')).toBe('1');
      expect(response.headers.getSetCookie()).toEqual([]);
    });
  });

  describe('what a page reads', () => {
    const headers = (held: AppliedCode | null) => new Headers(holding(held));
    const read = (search: Record<string, string | string[]>, held: AppliedCode | null = null) =>
      pageCode(headers(held), search, app);

    it('knows the code it carries, and forgets one that can no longer be used', async () => {
      const id = expect.any(String) as string;
      expect(await currentCode(headers(link('MAYA', 'x')), app)).toEqual({
        ...link('MAYA', 'x'),
        id,
      });
      expect(await currentCode(headers(typed('MAYA_OLD')), app)).toEqual({
        ...typed('MAYA_OLD'),
        id,
      });
      for (const gone of [null, link('SAM'), typed('NOBODY')]) {
        expect(await currentCode(headers(gone), app)).toBeNull();
      }
    });

    it('says nothing about a link whose code is the one applied', async () => {
      const applied = link('MAYA', 'intro');
      expect(await read({ code: 'maya', s: 'intro' }, applied)).toEqual({ applied, brought: null });
      expect(await read({}, applied)).toEqual({ applied, brought: null });
      expect(await read({ code: '  ' })).toEqual({ applied: null, brought: null });
      // Another code of the same streamer.
      expect((await read({ code: 'MAYA_OLD' }, applied)).brought).toBeNull();
    });

    it('offers another streamer’s link by hand, and one that could not be applied', async () => {
      const offer = { usable: true, link: { code: 'ALEX', tag: 'clip' } };
      const search = { code: 'alex', s: 'clip' };
      expect(await read(search, link('MAYA'))).toEqual({ applied: link('MAYA'), brought: offer });
      expect(await read(search)).toEqual({ applied: null, brought: offer });
    });

    it('says which code can’t be used, a suspended streamer’s no differently from none', async () => {
      for (const written of ['SAM', 'Nobody', '<b>']) {
        expect((await read({ code: written })).brought).toEqual({
          usable: false,
          written,
          by: 'link',
        });
        expect((await read({ typed: written })).brought).toEqual({
          usable: false,
          written,
          by: 'typed',
        });
      }
      expect((await read({ typed: 'x'.repeat(500) })).brought).toMatchObject({
        written: 'x'.repeat(40),
      });
      // An address that calls a real code unknown is not believed.
      expect((await read({ typed: 'MAYA' })).brought).toBeNull();
    });
  });

  describe('the code field and “Remove code”', () => {
    const limiter: RateLimiter = {
      check: async () => ({ allowed: true, retryAfterSeconds: 0 }),
    } as unknown as RateLimiter;
    const routes = codeRoutes(() => ({ sql: app }), { limiter, env: {} as never });
    const post = (body: Record<string, string>, held: AppliedCode | null = null) =>
      new Request(`${ORIGIN}/code`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', ...holding(held) },
        body: new URLSearchParams(body).toString(),
      });
    const apply = (code: string, held: AppliedCode | null = null, returnTo = '/games/horror') =>
      routes.apply(post({ code, returnTo }, held), undefined);
    const setBy = (response: Response) =>
      readCodeCookie(response.headers.get('set-cookie')?.split(';')[0] ?? null);

    it('applies a typed code and comes back to the price', async () => {
      const response = await apply(' maya ');
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe('/games/horror#price');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(setBy(response)).toEqual(typed('MAYA'));
    });

    it('sends an unknown code back to its field, as it was written', async () => {
      for (const [written, kept] of [
        ['Mayaa', 'Mayaa'],
        ['SAM', 'SAM'],
        ['<b>&', '%3Cb%3E%26'],
        ['', ''],
      ] as const) {
        const response = await apply(written);
        expect(response.headers.get('location'), written).toBe(
          `/games/horror?typed=${kept}#creator-code`,
        );
        expect(response.headers.get('set-cookie')).toBeNull();
      }
    });

    it('T11 changes nothing while a link’s code holds its place, whoever posts', async () => {
      const response = await apply('ALEX', link('MAYA'));
      expect(response.headers.get('location')).toBe('/games/horror#price');
      expect(response.headers.get('set-cookie')).toBeNull();
      // A typed code can be typed over, and a link’s that no longer works holds nothing.
      expect(setBy(await apply('ALEX', typed('MAYA')))).toEqual(typed('ALEX'));
      expect(setBy(await apply('ALEX', link('SAM')))).toEqual(typed('ALEX'));
    });

    it('removes the code by hand, and only leads back to this site', async () => {
      const remove = (returnTo: string) => routes.remove(post({ returnTo }, link('MAYA')));
      const response = await remove('/games/horror');
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe('/games/horror#price');
      expect(response.headers.get('set-cookie')).toMatch(/^__Host-sp_code=; .*Max-Age=0/);
      // “Use ALEX instead” leads to that link, which then finds nothing in its way.
      const other = await remove('/games/horror?code=ALEX&s=clip');
      expect(other.headers.get('location')).toBe('/games/horror?code=ALEX&s=clip#price');
      for (const away of ['https://evil.example/', '//evil.example', '/\\evil.example']) {
        expect((await remove(away)).headers.get('location'), away).toBe('/#price');
        expect((await apply('MAYA', null, away)).headers.get('location'), away).toBe('/#price');
        expect((await apply('NOBODY', null, away)).headers.get('location'), away).toBe(
          '/?typed=NOBODY#creator-code',
        );
      }
      // A path that turns into another host when it is tidied up is not tidied up.
      const dotted = await apply('NOBODY', null, '/.//evil.example');
      const { origin } = new URL(dotted.headers.get('location') ?? '', ORIGIN);
      expect(origin).toBe(ORIGIN);
      // One fragment, whatever the page's address had.
      expect((await remove('/#games')).headers.get('location')).toBe('/#price');
    });

    it('is rate-limited', async () => {
      const full = codeRoutes(() => ({ sql: app }), {
        limiter: { check: async () => ({ allowed: false, retryAfterSeconds: 9 }) } as never,
        env: {} as never,
      });
      const refused = await full.apply(post({ code: 'MAYA', returnTo: '/' }), undefined);
      expect(refused.status).toBe(429);
      expect(refused.headers.get('set-cookie')).toBeNull();
    });
  });
});

describe('the price with a code (T9, plan 5.2 step 2)', () => {
  it('is the discounted price, rounded as an order’s is, beside the list price', () => {
    for (const [list, toPay] of [
      [2999n, '$26.99'],
      [999n, '$8.99'],
      [1299n, '$11.69'],
    ] as const) {
      expect(storePrice(list, 1000).toPay).toBe(toPay);
    }
    expect(storePrice(2999n, 1000).list).toBe('$29.99');
    expect(storePrice(2999n, null)).toEqual({ toPay: '$29.99', list: null });
  });
});

describe('the price block’s code (design 7.2)', () => {
  const HORROR: StoreGamePage = {
    slug: 'horror',
    title: 'The Long Dark Hall',
    status: 'on_sale',
    listPriceCents: 2999n,
    platforms: ['windows'],
    pitch: '',
    genres: ['Horror'],
    features: [],
    contentDescriptors: ['violence'],
    credit: 'Made by Hall Studio.',
    requirements: [],
    capsule: null,
    keyArt: null,
    screenshots: [],
    trailer: null,
  };
  const render = (code: PageCode) => {
    vi.stubEnv('APP_ENV', 'test');
    const html = renderToStaticMarkup(
      createElement(GamePage, {
        game: HORROR,
        terms: gameTerms('horror'),
        code,
        notify: { botCheck: null, again: false },
        links: storeLinks,
      }),
    );
    const block = html.slice(html.indexOf('data-price-block'), html.indexOf('</section>'));
    return { html, block, says: block.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ') };
  };
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('shows “Code MAYA · 10% off”, both prices and “Remove code”, and no field to fill', () => {
    const { block, says, html } = render({ applied: link('MAYA'), brought: null });
    expect(says).toContain('List price $29.99 , with the code $26.99');
    expect(block).toContain('<s>$29.99</s>');
    expect(says.replaceAll(' ', '')).toContain('CodeMAYA·10%off');
    expect(says).toContain('Remove code');
    expect(html).not.toContain('name="code"');
    expect(html).not.toContain('Have a creator code?');
    // The phone's bar shows the price to pay too.
    const bar = html.slice(html.indexOf('data-game-bar'));
    expect(bar).toContain('$26.99');
    for (const words of block.split(/<[^>]+>/)) expect(copyProblems(words), words).toEqual([]);
  });

  it('asks “Have a creator code?” without one, its field closed', () => {
    const { block, says } = render({ applied: null, brought: null });
    expect(says).toContain('Have a creator code?');
    expect(block).toMatch(/<details[^>]*>/);
    expect(block).not.toMatch(/<details[^>]* open/);
    expect(block).toContain('name="code"');
    expect(block).not.toContain('<s>');
  });

  it('opens the field on an unknown code, with what was written and what is wrong', () => {
    const { block, says } = render({
      applied: null,
      brought: { usable: false, written: 'MAYAA', by: 'typed' },
    });
    expect(block).toMatch(/<details[^>]* open/);
    expect(block).toMatch(/<input[^>]*id="creator-code"[^>]*aria-invalid="true"/);
    expect(block).toContain('value="MAYAA"');
    expect(says).toContain('That code doesn’t exist. Check the spelling.');
  });

  it('says that a link’s unknown code changed nothing', () => {
    const { block, says } = render({
      applied: link('MAYA'),
      brought: { usable: false, written: 'NOBODY', by: 'link' },
    });
    expect(says).toContain('The code in this link doesn’t exist. Code MAYA still applies.');
    expect(block).not.toContain('name="code"');
  });

  it('T11 leaves another streamer’s link to the buyer’s own hand', () => {
    const other = { usable: true, link: { code: 'ALEX', tag: 'clip' } } as const;
    const { block, says } = render({ applied: link('MAYA'), brought: other });
    expect(says).toContain('This link has code ALEX. Yours is still MAYA.');
    expect(says).toContain('Use ALEX instead');
    expect(block).toContain('value="/games/horror?code=ALEX&amp;s=clip"');
    expect(says).toContain('$26.99');
    // Nothing applied, because the link could not be followed: the same button, by hand.
    const missed = render({ applied: null, brought: other });
    expect(missed.says).toContain('Use code ALEX');
    expect(missed.says).toContain('$29.99');
  });
});
