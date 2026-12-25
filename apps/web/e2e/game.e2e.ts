import { expect, test, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { e2eState, withAdmin } from './support/db';
import { CHANGES_GAMES } from './support/tags';

/**
 * The game pages (design 7.3 Game page, 7.2 Game hero, plan 9.1 P13, T10) in a browser, on the
 * real server and database. The horror game has stand-in pictures and a trailer
 * (`support/mock-assets.ts`); the other two show the page before its art arrives.
 */

const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 375, height: 812 };

const GAMES = [
  { slug: 'horror', title: 'Horror game', price: '$29.99', genres: ['Horror'] },
  { slug: 'cozy', title: 'Cozy platformer', price: '$9.99', genres: ['Cozy', 'Platformer'] },
  { slug: 'szr', title: 'SZR racing', price: '$12.99', genres: ['Racing'] },
] as const;

const canonical = (page: Page) => page.locator('link[rel="canonical"]').getAttribute('href');

/** How far down the page each of these is, in order. */
const tops = (page: Page, selectors: readonly string[]) =>
  page.evaluate(
    (all) =>
      all.map((selector) => document.querySelector(selector)?.getBoundingClientRect().top ?? NaN),
    selectors,
  );

for (const { slug, title, price, genres } of GAMES) {
  test(`${slug}: the page follows the blueprint`, async ({ page }) => {
    await page.setViewportSize(DESKTOP);
    const response = await page.goto(`/games/${slug}`);
    expect(response?.status()).toBe(200);
    await expect(page).toHaveTitle(`${title} · StreamerPay`);
    const article = page.locator(`article[data-game="${slug}"]`);
    const hero = article.locator('#game');

    // The hero: tags in the game's colour, the title on its 2px rule, the pitch and the price.
    const heading = hero.getByRole('heading', { level: 1 });
    await expect(heading).toHaveText(title);
    await expect(heading).toHaveClass(/t-display-xl/);
    await expect(page.locator('h1')).toHaveCount(1);
    const game = await article.evaluate((el) =>
      getComputedStyle(el).getPropertyValue('--sp-game').trim(),
    );
    expect(game).toMatch(/^#[0-9a-f]{6}$/i);
    const rgb = `rgb(${[1, 3, 5].map((at) => parseInt(game.slice(at, at + 2), 16)).join(', ')})`;
    const rule = await heading.evaluate((el) => {
      const style = getComputedStyle(el);
      return [style.borderBottomWidth, style.borderBottomColor];
    });
    expect(rule).toEqual(['2px', rgb]);
    for (const tag of [...genres, 'Coming soon']) {
      await expect(hero.getByText(tag, { exact: true })).toHaveCSS('color', rgb);
    }
    await expect(hero.locator('[data-price]')).toHaveText(price);
    await expect(hero.locator('[data-price]')).toHaveClass(/t-mono-xl/);
    await expect(hero.locator('[data-price-block]')).toContainText(
      'Plus sales tax or VAT where it applies, calculated at checkout.',
    );
    // No code, so nothing is struck out (`creator-code.e2e.ts` has the rest).
    await expect(article.locator('s, del')).toHaveCount(0);

    // Only the horror game carries a notice, under its pitch (plan 14.1).
    await expect(hero.locator('[data-content-notice]')).toHaveCount(slug === 'horror' ? 1 : 0);

    // Then the parts in the design's order.
    await expect(article.getByRole('heading', { level: 2 })).toHaveText([
      slug === 'horror' ? 'Trailer and screenshots' : 'Screenshots',
      'The game',
      'System requirements',
      'Platforms',
      'Refunds',
      'Studio',
    ]);
    const places = await tops(page, [
      'h1',
      '#media-title',
      '#features-title',
      '#requirements-title',
      '#platforms-title',
      '#refund-title',
      '#studio-title',
    ]);
    expect(places).toEqual([...places].sort((a, b) => a - b));
    await expect(
      article.getByRole('table', { name: 'What Windows needs to run it' }),
    ).toBeVisible();
    await expect(article).toContainText('Refund within 14 days if you’ve played under 2 hours.');
    // Nothing on the page moves by itself (6.3).
    expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
  });
}

test(
  'a renamed game keeps every old link working (P13, M1a exit)',
  { tag: CHANGES_GAMES },
  async ({ page }) => {
    const rename = (title: string) =>
      withAdmin((sql) => sql`UPDATE games SET title = ${title} WHERE slug = 'horror'`);
    await rename('The Long Dark Hall');
    try {
      // As printed in an old video, with that streamer's code and tag, and as typed by a viewer.
      for (const link of [
        '/games/horror',
        '/games/horror?code=MAYA&s=old-video',
        '/games/HORROR',
      ]) {
        const response = await page.goto(link);
        expect(response?.status(), link).toBe(200);
        expect(response?.request().redirectedFrom(), link).toBeNull();
        await expect(page.getByRole('heading', { level: 1 }), link).toHaveText(
          'The Long Dark Hall',
        );
        // One clean address for search engines and link previews.
        expect(new URL((await canonical(page)) ?? '').pathname, link).toBe('/games/horror');
        expect(new URL((await canonical(page)) ?? '').search, link).toBe('');
      }
      // The home page's card leads to the same place under the new name.
      await page.goto('/');
      const card = page.locator('#games a[data-game="horror"]');
      await expect(card).toContainText('The Long Dark Hall');
      await expect(card).toHaveAttribute('href', '/games/horror');
    } finally {
      await rename('Horror game');
    }
  },
);

test('an address that is no game’s is a 404', async ({ page }) => {
  for (const path of ['/games/nope', '/games/horror%27', '/games/-', '/games/horror/more']) {
    const response = await page.goto(path);
    expect(response?.status(), path).toBe(404);
  }
  expect((await page.request.get('/games/nope/preview')).status()).toBe(404);
});

test('the key art fills the hero: 21:9 on a desktop, 4:5 on a phone, faded into the page', async ({
  page,
}) => {
  const ratio = async () => {
    const box = await page.locator('[data-key-art]').boundingBox();
    return (box?.width ?? 0) / (box?.height ?? 1);
  };
  await page.setViewportSize(DESKTOP);
  await page.goto('/games/horror');
  const art = page.locator('[data-key-art] img');
  await expect(art).toHaveAttribute('alt', /^Horror game: /);
  await expect
    .poll(() => art.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBeGreaterThan(0);
  // From our own address, in a modern format.
  const source = await art.evaluate((img: HTMLImageElement) => img.currentSrc);
  expect(new URL(source).pathname).toBe('/_next/image');
  const picture = await page.request.get(source, { headers: { Accept: 'image/avif,image/webp' } });
  expect(picture.headers()['content-type']).toBe('image/avif');
  expect(await ratio()).toBeCloseTo(21 / 9, 1);
  await page.setViewportSize(PHONE);
  expect(await ratio()).toBeCloseTo(4 / 5, 1);
  const fade = await page
    .locator('[data-key-art]')
    .evaluate((el) => getComputedStyle(el, '::after').backgroundImage);
  expect(fade).toContain('linear-gradient');
});

test('the trailer waits for its button, under the content notice', async ({ page }) => {
  const video: string[] = [];
  page.on('request', (request) => {
    if (request.url().startsWith(e2eState().assetsOrigin))
      video.push(new URL(request.url()).pathname);
  });
  await page.setViewportSize(DESKTOP);
  await page.goto('/games/horror');
  const trailer = page.locator('[data-trailer]');
  await expect(trailer).toHaveAttribute('data-trailer', 'still');
  const notice = trailer.locator('[data-content-notice]');
  await expect(notice).toHaveText('Content notice: horror themes');
  const play = trailer.getByRole('button', { name: 'Play trailer' });
  const [noticeBox, playBox] = [await notice.boundingBox(), await play.boundingBox()];
  expect(noticeBox?.y).toBeLessThan(playBox?.y ?? 0);
  await play.scrollIntoViewIfNeeded();
  await page.waitForTimeout(500);
  await expect(page.locator('video')).toHaveCount(0);
  expect(video).toEqual([]);

  // By keyboard: it starts, with its controls and captions, and holds the focus.
  await play.focus();
  await page.keyboard.press('Enter');
  const player = page.locator('video');
  await expect(player).toBeFocused();
  await expect(player).toHaveAttribute('controls', '');
  await expect(player).toHaveAttribute('aria-label', 'Trailer for Horror game');
  await expect
    .poll(() => player.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(0);
  await expect
    .poll(() => player.evaluate((v: HTMLVideoElement) => v.textTracks[0]?.cues?.length ?? 0))
    .toBe(1);
  expect(await player.evaluate((v: HTMLVideoElement) => v.textTracks[0]?.mode)).toBe('showing');
  expect(new Set(video)).toEqual(
    new Set(['/games/horror/trailer.webm', '/games/horror/trailer.en.vtt']),
  );
});

test('nobody can start the horror trailer before they have met its notice (M2.27)', async ({
  browser,
}) => {
  const notice = 'Content notice: horror themes';
  for (const viewport of [PHONE, DESKTOP]) {
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    const media: string[] = [];
    page.on('request', (request) => {
      if (request.resourceType() === 'media' || /\.(webm|mp4|vtt)$/.test(request.url()))
        media.push(request.url());
    });
    await page.goto('/games/horror');
    // In the page's order, which is the one a screen reader follows: twice before the button.
    const order = await page
      .locator('[data-content-notice], [data-trailer] button')
      .evaluateAll((all) => all.map((element) => element.textContent));
    expect(order).toEqual([notice, notice, 'Play trailer']);
    const play = page.getByRole('button', { name: 'Play trailer' });
    const over = page.locator('[data-trailer] [data-content-notice]');
    await play.scrollIntoViewIfNeeded();
    // On the screen with the button, above it, and as large as the page's other small text.
    await expect(over).toBeInViewport({ ratio: 1 });
    await expect(play).toBeInViewport({ ratio: 1 });
    const [above, button] = [await over.boundingBox(), await play.boundingBox()];
    expect((above?.y ?? 0) + (above?.height ?? 0)).toBeLessThanOrEqual(button?.y ?? 0);
    await expect(over).toHaveCSS('opacity', '1');
    // Nothing plays or loads by itself, and nothing on the page is a player.
    await page.waitForTimeout(500);
    await expect(page.locator('video, audio, iframe')).toHaveCount(0);
    expect(media).toEqual([]);
    await context.close();
  }
  // Before any script has run there is the notice, and no way to play.
  const plain = await browser.newContext({ javaScriptEnabled: false, viewport: PHONE });
  const page = await plain.newPage();
  await page.goto('/games/horror');
  await expect(page.locator('[data-content-notice]')).toHaveText([notice, notice]);
  await page.getByRole('button', { name: 'Play trailer' }).click();
  await expect(page.locator('video, audio, iframe')).toHaveCount(0);
  await plain.close();
});

test('a trailer that does not load says so and can be tried again', async ({ page }) => {
  let refuse = true;
  await page.route('**/games/horror/trailer.webm', (route) =>
    refuse ? route.abort() : route.continue(),
  );
  await page.goto('/games/horror');
  await page.getByRole('button', { name: 'Play trailer' }).click();
  await expect(page.locator('[data-trailer] [role="alert"]')).toHaveText(
    'The trailer didn’t load. Check your connection and try again.',
  );
  // The video held the focus; its button takes it back.
  const again = page.getByRole('button', { name: 'Try again' });
  await expect(again).toBeFocused();
  refuse = false;
  await page.keyboard.press('Enter');
  await expect(page.locator('video')).toBeVisible();
  await expect(page.locator('[data-trailer] [role="alert"]')).toHaveCount(0);
});

test('on a phone the price stays in reach once the hero has gone', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await page.goto('/games/cozy');
  const bar = page.locator('[data-game-bar]');
  await expect(bar).toBeHidden();
  await page.locator('#studio-title').scrollIntoViewIfNeeded();
  await expect(bar).toBeVisible();
  await expect(bar).toContainText('$9.99');
  // Where it leads is the notify-me form's own check (notify.e2e.ts).
  await expect(bar.getByRole('link', { name: 'Notify me' })).toHaveAttribute(
    'href',
    '#notify-email',
  );
  const box = await bar.boundingBox();
  expect(box?.x).toBe(0);
  expect(box?.width).toBe(PHONE.width);
  expect(Math.round((box?.y ?? 0) + (box?.height ?? 0))).toBe(PHONE.height);
  // It carries a price, so it comes and goes at once (6.3).
  expect(await bar.evaluate((el) => getComputedStyle(el).transitionDuration)).toBe('0s');
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);

  // What has the focus is never under it (WCAG 2.4.11), down to the last thing on the page.
  const last = page.getByRole('contentinfo').getByRole('combobox', { name: 'Theme' });
  const pastTheHero = () =>
    page.evaluate(() => {
      const hero = document.getElementById('game')?.getBoundingClientRect();
      window.scrollBy(0, (hero?.bottom ?? 0) + 1);
    });
  for (const target of [page.getByRole('contentinfo').getByRole('link').first(), last]) {
    await page.evaluate(() => window.scrollTo(0, 0));
    await pastTheHero();
    await expect(bar).toBeVisible();
    await target.focus();
    const [focused, over] = [await target.boundingBox(), await bar.boundingBox()];
    expect((focused?.y ?? 0) + (focused?.height ?? 0)).toBeLessThanOrEqual(over?.y ?? 0);
  }
  // Scrolled right down, the footer's last line is clear of it too.
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  const company = await page.getByRole('contentinfo').locator('p').last().boundingBox();
  expect((company?.y ?? 0) + (company?.height ?? 0)).toBeLessThanOrEqual(
    (await bar.boundingBox())?.y ?? 0,
  );
  // Back at the top the hero has the price, and the bar is gone.
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(bar).toBeHidden();

  // A desktop has no bar.
  await page.setViewportSize(DESKTOP);
  await page.locator('#studio-title').scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  await expect(bar).toBeHidden();
});

test(
  'a retired game keeps its page and points to the others',
  { tag: CHANGES_GAMES },
  async ({ page }) => {
    await withAdmin((sql) => sql`UPDATE games SET status = 'retired' WHERE slug = 'szr'`);
    try {
      const response = await page.goto('/games/szr?code=MAYA');
      expect(response?.status()).toBe(200);
      await expect(page.getByText('This game is no longer on sale.')).toBeVisible();
      await expect(page.locator('[data-price]')).toHaveCount(0);
      await page.getByRole('link', { name: 'See our games' }).click();
      await expect(page).toHaveURL(/\/#games$/);
      await expect(page.locator('#games li > a')).toHaveCount(2);
    } finally {
      await withAdmin((sql) => sql`UPDATE games SET status = 'announced' WHERE slug = 'szr'`);
    }
  },
);

test('a pasted link previews with the game’s own picture', async ({ page, baseURL }) => {
  await page.goto('/games/cozy?code=MAYA');
  const meta = (property: string) =>
    page.locator(`meta[property="${property}"], meta[name="${property}"]`).getAttribute('content');
  expect(await meta('og:title')).toBe('Cozy platformer');
  expect(await meta('og:description')).toBe('A cozy platformer of about 6 to 8 hours.');
  expect(await meta('og:url')).toBe(`${baseURL}/games/cozy`);
  expect(await meta('og:image')).toBe(`${baseURL}/games/cozy/preview`);
  expect(await meta('og:image:alt')).toBe('Cozy platformer');
  expect(await meta('twitter:card')).toBe('summary_large_image');
  const picture = await page.request.get('/games/cozy/preview');
  expect(picture.status()).toBe(200);
  expect(picture.headers()['content-type']).toBe('image/png');
  expect(picture.headers()['cache-control']).toBe('public, max-age=3600');
  const png = await picture.body();
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1200, 630]);
  // Each game has its own.
  expect((await (await page.request.get('/games/szr/preview')).body()).equals(png)).toBe(false);
});

test('only a game’s page may load the trailer’s address', async ({ page }) => {
  const policy = async (path: string) =>
    (await page.request.get(path)).headers()['content-security-policy'] ?? '';
  const { assetsOrigin } = e2eState();
  expect(await policy('/games/horror')).toContain(`media-src 'self' ${assetsOrigin};`);
  for (const path of ['/', '/c/maya', '/join', '/games/horror/preview', '/no-such-page']) {
    expect(await policy(path), path).not.toContain('media-src');
    expect(await policy(path), path).not.toContain(assetsOrigin);
  }
});

for (const theme of ['dark', 'light'] as const) {
  for (const [size, viewport] of Object.entries({
    desktop: DESKTOP,
    phone: PHONE,
    // WCAG 1.4.10: nothing is lost or cut off, and nothing scrolls sideways.
    'smallest phone': { width: 320, height: 640 },
  })) {
    test(`has no accessibility violations (axe, ${theme}, ${size})`, async ({ browser }) => {
      const context = await browser.newContext({ viewport });
      await context.addCookies([
        { name: 'sp_theme', value: theme, domain: 'localhost', path: '/' },
      ]);
      const page = await context.newPage();
      for (const slug of ['horror', 'cozy']) {
        await page.goto(`/games/${slug}`);
        await expectNoAxeViolations(page);
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          ),
        ).toBe(0);
      }
      await context.close();
    });
  }
}
