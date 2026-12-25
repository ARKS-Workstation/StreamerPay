import { gameTerms } from '@sp/config';
import {
  createSessionStore,
  migrate,
  type RateLimiter,
  type SessionStore,
  type StoreGamePage,
} from '@sp/db';
import {
  CODE_COOKIE_NAME,
  readCodeCookie,
  serializeCodeCookie,
  serializeSessionCookie,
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

import { seedStoreCreators } from './e2e/support/store-creators';
import {
  codeRoutes,
  currentCode,
  followCodeLink,
  heldCode,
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
/** The Cookie header of a browser that holds `applied`, and the session of whoever is signed in. */
const holding = (applied: AppliedCode | null, session = ''): Record<string, string> => {
  const code = applied ? (serializeCodeCookie(applied, null).split(';')[0] ?? '') : '';
  const cookie = [code, session].filter((one) => one !== '').join('; ');
  return cookie ? { cookie } : {};
};

describe('creator codes in the store', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  /** The session cookies of the two streamers, and of a buyer. */
  let maya = '';
  let alex = '';
  let buyer = '';
  const deps = () => ({ sql: app, sessions });

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    const made = await seedStoreCreators(db.sql);
    sessions = createSessionStore(app);
    const signIn = async (userId: string) => {
      const { token } = await sessions.signIn({ userId, method: 'email_code' });
      return serializeSessionCookie(token, 60).split(';')[0] ?? '';
    };
    maya = await signIn(made.maya.userId);
    alex = await signIn(made.alex.userId);
    const [viewer] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('viewer@buyer.test', 'viewer@buyer.test')
      RETURNING id
    `;
    buyer = await signIn(viewer?.id ?? '');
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
        deps,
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
      for (const path of ['/c/sam', '/c/nobody', '/c/maya/avatar']) {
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

  describe('a streamer’s own code (AT-25, plan 6.2)', () => {
    const follow = (path: string, held: AppliedCode | null, session: string) =>
      followCodeLink(
        new Request(`${ORIGIN}${path}`, { headers: { ...OPENING, ...holding(held, session) } }),
        deps,
      );
    const read = (
      search: Record<string, string>,
      held: AppliedCode | null,
      session: string,
    ): Promise<PageCode> => pageCode(new Headers(holding(held, session)), search, deps());

    it('AT-25 is not applied by their own link, their page or an old code of theirs', async () => {
      for (const path of [
        '/games/horror?code=MAYA&s=x',
        '/games/horror?code=maya_old',
        '/c/maya',
      ]) {
        const followed = await follow(path, null, maya);
        // Somebody opened the link all the same (9.3).
        expect(followed?.code.code, path).toMatch(/^MAYA/);
        expect(followed?.applied, path).toBeNull();
        // It takes no other streamer's place, typed ones included.
        expect((await follow(path, typed('ALEX'), maya))?.applied, path).toBeNull();
        // For another streamer, a buyer and a visitor it is a link like any other.
        for (const session of [alex, buyer, '']) {
          expect((await follow(path, null, session))?.applied?.code, path).toMatch(/^MAYA/);
        }
      }
    });

    it('holds no place once they are signed in: the next link applies', async () => {
      const next = await follow('/games/horror?code=ALEX', link('MAYA'), maya);
      expect(next?.applied).toEqual(link('ALEX'));
      const others = await follow('/games/horror?code=ALEX', link('MAYA'), buyer);
      expect(others?.applied).toBeNull();
    });

    it('gives them no discount, and the page says which code it is', async () => {
      const own = (written: string, by: 'link' | 'typed' | 'held') => ({
        applied: null,
        brought: { usable: false, why: 'own', written, by },
      });
      expect(await read({ code: 'maya' }, null, maya)).toEqual(own('MAYA', 'link'));
      expect(await read({ typed: 'maya_old' }, null, maya)).toEqual(own('MAYA_OLD', 'typed'));
      expect(await read({}, link('MAYA', 'intro'), maya)).toEqual(own('MAYA', 'held'));
      // Beside another's code, which goes on applying.
      expect(await read({ code: 'MAYA' }, link('ALEX'), maya)).toEqual({
        ...own('MAYA', 'link'),
        applied: link('ALEX'),
      });
      // Another's link is theirs to use by hand, if it could not be followed.
      expect(await read({ code: 'ALEX' }, link('MAYA'), maya)).toEqual({
        applied: null,
        brought: { usable: true, link: { code: 'ALEX', tag: null } },
      });
      expect(await read({ code: 'MAYA' }, link('MAYA'), buyer)).toEqual({
        applied: link('MAYA'),
        brought: null,
      });
    });

    it('is known as theirs wherever a code is asked for', async () => {
      const headers = new Headers(holding(link('MAYA'), maya));
      expect(await heldCode(headers, deps())).toMatchObject({ code: 'MAYA', own: true });
      expect(await currentCode(headers, deps())).toBeNull();
      const other = new Headers(holding(link('MAYA'), alex));
      expect(await currentCode(other, deps())).toMatchObject({ code: 'MAYA', own: false });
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
      pageCode(headers(held), search, deps());

    it('knows the code it carries, and forgets one that can no longer be used', async () => {
      const whose = {
        id: expect.any(String) as string,
        creatorId: expect.any(String) as string,
        own: false,
      };
      expect(await currentCode(headers(link('MAYA', 'x')), deps())).toEqual({
        ...link('MAYA', 'x'),
        ...whose,
      });
      expect(await currentCode(headers(typed('MAYA_OLD')), deps())).toEqual({
        ...typed('MAYA_OLD'),
        ...whose,
      });
      for (const gone of [null, link('SAM'), typed('NOBODY')]) {
        expect(await currentCode(headers(gone), deps())).toBeNull();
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
        const unknown = { usable: false, why: 'unknown', written };
        expect((await read({ code: written })).brought).toEqual({ ...unknown, by: 'link' });
        expect((await read({ typed: written })).brought).toEqual({ ...unknown, by: 'typed' });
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
    const routes = codeRoutes(deps, { limiter, env: {} as never });
    const post = (body: Record<string, string>, held: AppliedCode | null = null, session = '') =>
      new Request(`${ORIGIN}/code`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', ...holding(held, session) },
        body: new URLSearchParams(body).toString(),
      });
    const apply = (
      code: string,
      held: AppliedCode | null = null,
      returnTo = '/games/horror',
      session = '',
    ) => routes.apply(post({ code, returnTo }, held, session), undefined);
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
      // One fragment: a typed code leads to the price, whatever the page's address had.
      expect((await apply('MAYA', null, '/#games')).headers.get('location')).toBe('/#price');
    });

    it('comes back from “Use MAYA instead” to the part of a streamer’s page it was on', async () => {
      const returnTo = '/c/maya?s=profile#code';
      const response = await routes.remove(post({ returnTo }, link('ALEX')));
      expect(response.headers.get('location')).toBe(returnTo);
      expect(response.headers.get('set-cookie')).toMatch(/^__Host-sp_code=; .*Max-Age=0/);
    });

    it('AT-25 refuses a streamer their own code, old ones too, however it is written', async () => {
      for (const written of ['MAYA', ' maya ', 'Maya_Old']) {
        const refused = await apply(written, null, '/games/horror', maya);
        expect(refused.headers.get('location'), written).toBe(
          `/games/horror?typed=${written.trim()}#creator-code`,
        );
        expect(refused.headers.get('set-cookie')).toBeNull();
      }
      // It works for everybody else, streamers and buyers, and another's works for them.
      for (const session of [alex, buyer, '']) {
        expect(setBy(await apply('MAYA', null, '/', session))).toEqual(typed('MAYA'));
      }
      expect(setBy(await apply('ALEX', null, '/', maya))).toEqual(typed('ALEX'));
      // One they carry from before they signed in holds no place, though a link brought it.
      expect(setBy(await apply('ALEX', link('MAYA'), '/', maya))).toEqual(typed('ALEX'));
      // And theirs takes nobody's.
      expect((await apply('MAYA', typed('ALEX'), '/', maya)).headers.get('set-cookie')).toBeNull();
    });

    it('is rate-limited', async () => {
      const full = codeRoutes(deps, {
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
    expect(storePrice(2999n, null)).toEqual({ toPay: '$29.99', cents: 2999n, list: null });
    expect(storePrice(2999n, 1000).cents).toBe(2699n);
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
        offer: { state: 'open', copy: null },
        live: [],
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
      brought: { usable: false, why: 'unknown', written: 'MAYAA', by: 'typed' },
    });
    expect(block).toMatch(/<details[^>]* open/);
    expect(block).toMatch(/<input[^>]*id="creator-code"[^>]*aria-invalid="true"/);
    expect(block).toContain('value="MAYAA"');
    expect(says).toContain('That code doesn’t exist. Check the spelling.');
  });

  it('says that a link’s unknown code changed nothing', () => {
    const { block, says } = render({
      applied: link('MAYA'),
      brought: { usable: false, why: 'unknown', written: 'NOBODY', by: 'link' },
    });
    expect(says).toContain('The code in this link doesn’t exist. Code MAYA still applies.');
    expect(block).not.toContain('name="code"');
  });

  it('says whom the sale supports when a link brought the buyer, not for a typed code', () => {
    const { block, says } = render({ applied: link('MAYA'), brought: null });
    expect(says.replaceAll(' ', '')).toContain('Supporting:MAYA');
    expect(block).toContain('data-supporting');
    expect(render({ applied: typed('MAYA'), brought: null }).block).not.toContain(
      'data-supporting',
    );
  });

  it('AT-25 tells a streamer that a code is their own, and shows the full price', () => {
    const own = { usable: false, why: 'own', written: 'MAYA' } as const;
    const inField = render({ applied: null, brought: { ...own, by: 'typed' } });
    expect(inField.block).toMatch(/<details[^>]* open/);
    expect(inField.block).toMatch(/<input[^>]*id="creator-code"[^>]*aria-invalid="true"/);
    expect(inField.says).toContain('You can’t use your own code.');
    expect(inField.block).not.toContain('data-code-note');

    // Their own link is not a mistake: a note, with the field closed under its button.
    for (const by of ['link', 'held'] as const) {
      const { block, says } = render({ applied: null, brought: { ...own, by } });
      expect(says).toContain('You can’t use your own code. Everyone else gets 10% off with MAYA.');
      expect(block).not.toMatch(/<details[^>]* open/);
      expect(says).toContain('$29.99');
      expect(says).not.toContain('$26.99');
    }
    const beside = render({ applied: link('ALEX'), brought: { ...own, by: 'link' } });
    expect(beside.says).toContain('You can’t use your own code. Code ALEX still applies.');
    expect(beside.says).toContain('$26.99');
    for (const words of inField.block.split(/<[^>]+>/)) {
      expect(copyProblems(words), words).toEqual([]);
    }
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
