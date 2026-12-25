import { gameTerms } from '@sp/config';
import type { LiveSeller, StoreGamePage } from '@sp/db';
import { storeLinks } from '@sp/domain';
import { copyProblems } from '@sp/ui';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PageCode } from './lib/creator-code';
import type { Offer } from './lib/sales';
import { stillToCome } from './storefront/requirements';
import { refundRule } from './storefront/game-page';
import { TAX_NOTE } from './storefront/price-block';

/** A game's page as it renders (design 7.3 Game page, 7.2), without a browser. */

const HORROR: StoreGamePage = {
  slug: 'horror',
  title: 'The Long Dark Hall',
  status: 'announced',
  listPriceCents: 2999n,
  platforms: ['windows', 'mac'],
  pitch: 'Twenty hours in one house.',
  genres: ['Horror'],
  features: ['No launcher to install.'],
  contentDescriptors: ['violence', 'flashing lights'],
  credit: 'Made by Hall Studio.',
  requirements: [
    {
      platform: 'windows',
      level: 'minimum',
      os: 'Windows 10, 64-bit',
      processor: 'Core i5-8400',
      memory: '8 GB',
      graphics: null,
      storage: null,
    },
    {
      platform: 'windows',
      level: 'recommended',
      os: 'Windows 11, 64-bit',
      processor: null,
      memory: '16 GB',
      graphics: null,
      storage: null,
    },
  ],
  capsule: null,
  keyArt: { file: 'games/horror/key-art.jpg', alt: 'A hall with one lamp' },
  screenshots: [
    { file: 'games/horror/1.jpg', alt: 'The stairs' },
    { file: 'games/horror/2.jpg', alt: 'The cellar' },
  ],
  trailer: {
    file: 'games/horror/trailer.mp4',
    alt: 'The front door',
    poster: 'games/horror/trailer.jpg',
    captions: 'games/horror/trailer.en.vtt',
  },
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

/** Renders the page with the bucket at `assets`, or with none. */
async function render(
  game: StoreGamePage,
  {
    assets,
    links = storeLinks,
    code = { applied: null, brought: null },
    offer = game.status === 'announced' ? null : { state: 'open', copy: null },
    live = [],
  }: {
    assets?: string;
    links?: typeof storeLinks;
    code?: PageCode;
    offer?: Offer | null;
    live?: LiveSeller[];
  } = {},
): Promise<string> {
  vi.resetModules();
  vi.stubEnv('APP_ENV', 'test');
  vi.stubEnv('ASSETS_ORIGIN', assets ?? '');
  const { GamePage } = await import('./storefront/game-page');
  return renderToStaticMarkup(
    createElement(GamePage, {
      game,
      terms: gameTerms(game.slug),
      code,
      offer,
      live,
      notify: { botCheck: null, again: false },
      links,
    }),
  );
}

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('the game page (design 7.3)', () => {
  it('says everything in the blueprint’s order', async () => {
    const said = text(await render(HORROR, { assets: 'https://cdn.example.com' }));
    const order = [
      'The Long Dark Hall',
      'Twenty hours in one house.',
      'Content notice: violence and flashing lights',
      '$29.99',
      'Trailer and screenshots',
      'Play trailer',
      'No launcher to install.',
      'System requirements',
      'Windows 10, 64-bit',
      'Platforms',
      'macOS',
      'Refund within 14 days if you’ve played under 2 hours.',
      'Made by Hall Studio.',
    ].map((part) => [part, said.indexOf(part)] as const);
    for (const [part, at] of order) expect(at, part).toBeGreaterThanOrEqual(0);
    const places = order.map(([, at]) => at);
    expect(places).toEqual([...places].sort((a, b) => a - b));
  });

  it('shows who is live with it between the pictures and the features, and leads to their channel', async () => {
    const live: LiveSeller[] = [
      {
        handle: 'maya',
        name: 'Maya <Live>',
        platform: 'twitch',
        url: 'https://www.twitch.tv/maya',
        hasPicture: true,
      },
      {
        handle: 'noa',
        name: 'Noa',
        platform: 'youtube',
        url: 'https://www.youtube.com/channel/UCnoa',
        hasPicture: false,
      },
    ];
    const html = await render(HORROR, { assets: 'https://cdn.example.com', live });
    const said = text(html);
    expect(said).toContain('Live now Maya &lt;Live&gt; LIVE on Twitch N Noa LIVE on YouTube');
    expect(said.indexOf('Trailer and screenshots')).toBeLessThan(said.indexOf('Live now'));
    expect(said.indexOf('Live now')).toBeLessThan(said.indexOf('No launcher to install.'));
    // Their channel and nothing else: no code, no link of ours (plan 9.11).
    const strip = html.slice(html.indexOf('data-live-now'), html.indexOf('id="features-title"'));
    expect([...strip.matchAll(/href="([^"]*)"/g)].map(([, href]) => href)).toEqual([
      'https://www.twitch.tv/maya',
      'https://www.youtube.com/channel/UCnoa',
    ]);
    expect([...strip.matchAll(/src="([^"]*)"/g)].map(([, src]) => src)).toEqual([
      storeLinks.creatorAvatar('maya'),
    ]);
    expect(await render(HORROR)).not.toContain('Live now');
  });

  it('knows only the game and the links it is given: never the site’s name or address', async () => {
    vi.stubEnv('PUBLIC_ORIGIN', 'https://streamerpay.example');
    for (const status of ['announced', 'on_sale', 'retired'] as const) {
      const html = await render(
        { ...HORROR, status },
        {
          assets: 'https://cdn.example.com',
          links: {
            games: 'https://games.example/all',
            game: (slug) => `/of/${slug}`,
            creator: (handle) => `/of/by/${handle}`,
            creatorAvatar: (handle) => `/of/by/${handle}/picture`,
            creatorVideoPicture: (handle, video) => `/of/by/${handle}/${video}`,
            invite: (code) => `/of/join/${code}`,
            checkout: (slug) => `/of/buy/${slug}`,
            library: '/of/library',
            applyCode: '/of/apply',
            removeCode: '/of/remove',
            notify: '/of/notify',
            privacy: '/of/privacy',
          },
        },
      );
      expect(html, status).not.toMatch(/streamerpay/i);
      const addresses = [...html.matchAll(/ (?:href|action|name="returnTo" value)="([^"]+)"/g)].map(
        ([, to]) => to,
      );
      const code = ['/of/apply', '/of/horror'];
      expect(addresses, status).toEqual(
        {
          announced: [...code, '/of/notify', '/of/privacy', '#notify-email'],
          // The button, and the one in the bar on a phone.
          on_sale: [...code, '/of/buy/horror', '/of/buy/horror'],
          retired: ['https://games.example/all'],
        }[status],
      );
    }
  });

  it('takes the refund rule from the game’s own terms', () => {
    expect(refundRule(gameTerms('horror'))).toBe(
      'Refund within 14 days if you’ve played under 2 hours.',
    );
    expect(refundRule({ refund_window_days: 30, refund_max_play_minutes: 90 })).toBe(
      'Refund within 30 days if you’ve played under 90 minutes.',
    );
  });

  it('notes tax by how prices treat it (O6)', () => {
    expect(TAX_NOTE.exclusive).toBe(
      'Plus sales tax or VAT where it applies, calculated at checkout.',
    );
    expect(TAX_NOTE.inclusive).toBe('Includes VAT where it applies.');
    for (const note of Object.values(TAX_NOTE)) expect(copyProblems(note)).toEqual([]);
  });

  it('says a price can still change only while it is a placeholder, before launch', async () => {
    const note = 'This price can still change before launch.';
    expect(await render(HORROR)).not.toContain(note);
    const cozy = { ...HORROR, slug: 'cozy', listPriceCents: 999n };
    expect(await render(cozy)).toContain(note);
    expect(await render({ ...cozy, status: 'on_sale' })).not.toContain(note);
  });

  it('keeps the page of a game that is no longer sold, without a price', async () => {
    const html = await render({ ...HORROR, status: 'retired' });
    expect(html).toContain('This game is no longer on sale.');
    expect(html).toContain('href="/#games"');
    expect(html).not.toContain('$29.99');
    expect(html).not.toContain('Coming soon');
    expect(html).not.toContain('data-game-bar');
  });

  it('shows the content notice over the trailer’s still, and fetches no video before a press', async () => {
    const html = await render(HORROR, { assets: 'https://cdn.example.com' });
    expect(html.match(/data-content-notice/g)).toHaveLength(2);
    const trailer = html.slice(html.indexOf('data-trailer="still"'));
    expect(trailer.indexOf('Content notice')).toBeLessThan(trailer.indexOf('Play trailer'));
    expect(html).not.toContain('<video');
    expect(html).not.toContain('trailer.mp4');
    // No game notice, no row.
    expect(await render({ ...HORROR, contentDescriptors: [] })).not.toContain('Content notice');
  });

  it('loads the key art first and the rest as they come into view, with no inline styles', async () => {
    const html = await render(HORROR, { assets: 'https://cdn.example.com' });
    const pictures = html.match(/<img[^>]*>/g) ?? [];
    expect(pictures).toHaveLength(4);
    expect(pictures[0]).toMatch(/loading="eager"/);
    expect(pictures[0]).toMatch(/fetchpriority="high"/i);
    expect(pictures[0]).toContain('alt="A hall with one lamp"');
    for (const picture of pictures.slice(1)) expect(picture).toContain('loading="lazy"');
    for (const picture of pictures) {
      // From our own image address, never the bucket's.
      expect(picture).toMatch(/src="\/_next\/image\?url=https%3A%2F%2Fcdn\.example\.com%2F/);
      expect(picture).toMatch(/sizes="[^"]+"/);
    }
    // The page's policy refuses style attributes.
    expect(html).not.toMatch(/\sstyle="/);
  });

  it('draws its placeholder, and says the pictures are coming, while there is no bucket', async () => {
    const html = await render(HORROR);
    expect(html).toContain('data-placeholder');
    expect(html).not.toContain('<img');
    expect(text(html)).toContain('On their way. You’ll see them here before launch.');
    // On sale without pictures, it promises nothing.
    expect(text(await render({ ...HORROR, status: 'on_sale' }))).not.toContain('On their way');
  });
});

describe('the Buy button (design 7.2)', () => {
  const ON_SALE: StoreGamePage = { ...HORROR, status: 'on_sale' };
  /** The part of the page with the price, and the bar on a phone. */
  const parts = async (options: Parameters<typeof render>[1] = {}, game = ON_SALE) => {
    const html = await render(game, options);
    const at = html.indexOf('data-game-bar');
    return {
      html,
      hero: html.slice(html.indexOf('data-price-block'), html.indexOf('</section>')),
      bar: at === -1 ? null : html.slice(at),
    };
  };
  const maya: PageCode = {
    applied: { code: 'MAYA', source: 'link', tag: null },
    brought: null,
  };

  it('names the price that is paid, and leads to the checkout by a plain link', async () => {
    const plain = await parts();
    expect(plain.hero).toMatch(/<a [^>]*href="\/checkout\/horror"[^>]*>.*?Buy for \$29\.99/s);
    const { hero, bar } = await parts({ code: maya });
    expect(text(hero)).toContain('Buy for $26.99');
    // The bar has the price beside its button.
    expect(text(bar ?? '')).toMatch(/\$26\.99.*Buy/);
    expect(bar).toContain('href="/checkout/horror"');
    // One yellow button in the hero, and no form that asks to be told of the launch.
    expect(hero).not.toContain('data-notify');
  });

  it('says why nobody can buy right now, and leads nowhere', async () => {
    for (const [state, reason, short] of [
      ['paused', 'Sales are paused for a moment. Try again soon.', 'Sales are paused'],
      ['closed', 'We can’t take payments yet.', 'Not for sale yet'],
    ] as const) {
      const { html, hero, bar } = await parts({ offer: { state, copy: null } });
      expect(hero, state).toMatch(/<button [^>]*aria-disabled="true"[^>]*>.*?Buy for \$29\.99/s);
      expect(text(hero), state).toContain(reason);
      expect(text(bar ?? ''), state).toContain(short);
      expect(html, state).not.toContain('/checkout/');
      for (const words of [reason, short]) expect(copyProblems(words), words).toEqual([]);
    }
  });

  it('AT-27 is “In your library” for whoever bought the game, at the price without a code', async () => {
    const { html, hero, bar } = await parts({
      code: maya,
      offer: { state: 'open', copy: 'bought' },
    });
    expect(hero).toMatch(/<a [^>]*href="\/library"[^>]*>.*?In your library/s);
    expect(html).not.toContain('Buy for');
    expect(html).not.toContain('/checkout/');
    expect(text(hero)).toContain('$29.99');
    expect(hero).not.toContain('MAYA');
    expect(hero).not.toContain('Have a creator code?');
    // There is nothing to buy, so nothing follows them down the page.
    expect(bar).toBeNull();
    // Not even while the sales are paused, and not where we ended their copy: the library says so.
    for (const offer of [
      { state: 'paused', copy: 'bought' },
      { state: 'open', copy: 'ended' },
    ] as const) {
      const other = await parts({ offer });
      expect(text(other.hero)).toContain('In your library');
      expect(other.html).not.toContain('/checkout/');
      expect(text(other.hero)).not.toContain('Sales are paused');
    }
  });

  it('still sells the game to whoever has a free copy, and says that they have it', async () => {
    const { hero } = await parts({ offer: { state: 'open', copy: 'free' } });
    expect(text(hero)).toContain('Buy for $29.99');
    expect(text(hero)).toContain('You have a free copy in your library .');
    expect(hero).toContain('href="/library"');
  });

  it('leads to the library from a game that is no longer sold, for whoever has it', async () => {
    const retired = { ...HORROR, status: 'retired' } as const;
    for (const copy of ['bought', 'free'] as const) {
      const html = await render(retired, { offer: { state: 'open', copy } });
      expect(html, copy).toContain('This game is no longer on sale.');
      expect(text(html), copy).toContain('In your library');
      expect(text(html), copy).not.toContain('See our games');
    }
  });

  it('says what the game needs beside the price, once it can be bought (Buyer Terms 11.5)', async () => {
    const needs = (html: string) =>
      /<ul [^>]*aria-label="What the game needs".*?<\/ul>/s.exec(html)?.[0] ?? '';
    const said = text(needs((await parts()).hero));
    for (const part of [
      'Needs an account',
      'Activate it online once per device',
      'up to 3 at a time',
      'online at least every 30 days',
      'Reports your playtime',
    ]) {
      expect(said, part).toContain(part);
    }
    expect(copyProblems(said)).toEqual([]);
    expect(needs(await render(HORROR))).toBe('');
  });
});

describe('system requirements', () => {
  it('lists what each level needs, and says what is still to come before launch', async () => {
    const html = await render(HORROR);
    const table = html.slice(html.indexOf('<table'), html.indexOf('</table>'));
    expect(table.match(/<tr>/g)).toHaveLength(4);
    expect(text(table)).toMatch(/Windows Minimum Recommended System Windows 10, 64-bit/);
    expect(text(table)).toMatch(/Processor Core i5-8400 To come Memory 8 GB 16 GB/);
    expect(table).not.toContain('Graphics');
    expect(text(html)).toContain('Graphics and storage to come before launch.');
    expect(text(await render({ ...HORROR, status: 'on_sale' }))).not.toContain('to come before');
  });

  it('names one missing thing, several, or none', () => {
    const [level] = HORROR.requirements;
    if (!level) throw new Error('no level');
    expect(stillToCome([{ ...level, graphics: 'GTX 1060' }])).toBe(
      'Storage to come before launch.',
    );
    expect(stillToCome([{ ...level, processor: null }])).toBe(
      'Processor, graphics, and storage to come before launch.',
    );
    expect(stillToCome([{ ...level, graphics: 'GTX 1060', storage: '12 GB' }])).toBeNull();
  });
});

describe('the game card’s picture (design 7.2)', () => {
  const card = async (assets: string) => {
    vi.resetModules();
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('ASSETS_ORIGIN', assets);
    const { GameCard } = await import('./storefront/game-card');
    return renderToStaticMarkup(
      createElement(GameCard, {
        slug: 'horror',
        href: '/games/horror',
        title: 'The Long Dark Hall',
        preLaunch: true,
        price: { toPay: '$29.99', list: null },
        platforms: ['windows'],
        capsule: { file: 'games/horror/capsule.jpg', alt: 'The Long Dark Hall' },
      }),
    );
  };

  it('is the capsule once there is one, silent beside the name, and the placeholder until then', async () => {
    const drawn = await card('https://cdn.example.com');
    expect(drawn).toMatch(/<img[^>]*alt=""/);
    expect(drawn).toContain('games%2Fhorror%2Fcapsule.jpg');
    expect(drawn).not.toContain('data-placeholder');
    const waiting = await card('');
    expect(waiting).toContain('data-placeholder');
    expect(waiting).not.toContain('<img');
  });
});

describe('pictures for the link previews (design 12.5)', () => {
  const read = async (response: () => Promise<Response>) => {
    vi.resetModules();
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('ASSETS_ORIGIN', 'https://cdn.example.com');
    const { assetData } = await import('./lib/assets');
    const fetcher = vi.fn<typeof fetch>(response);
    const data = await assetData('games/horror/capsule.png', fetcher);
    expect(fetcher.mock.calls[0]?.[0]).toBe('https://cdn.example.com/games/horror/capsule.png');
    return data;
  };
  const answer = (body: BodyInit, type: string, status = 200) =>
    Promise.resolve(new Response(body, { status, headers: { 'Content-Type': type } }));

  it('holds a JPEG or PNG, and goes without anything else or a bucket that fails', async () => {
    expect(await read(() => answer('png', 'image/png'))).toBe('data:image/png;base64,cG5n');
    expect(await read(() => answer('<svg/>', 'image/svg+xml'))).toBeNull();
    expect(await read(() => answer('gone', 'image/png', 404))).toBeNull();
    expect(await read(() => answer(new Uint8Array(7 * 1024 * 1024), 'image/png'))).toBeNull();
    expect(await read(() => Promise.reject(new TypeError('fetch failed')))).toBeNull();
  });
});
