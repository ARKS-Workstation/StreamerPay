import { gameTerms } from '@sp/config';
import type { StoreGamePage } from '@sp/db';
import { storeLinks } from '@sp/domain';
import { copyProblems } from '@sp/ui';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PageCode } from './lib/creator-code';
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
  }: { assets?: string; links?: typeof storeLinks; code?: PageCode } = {},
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
          on_sale: code,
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
