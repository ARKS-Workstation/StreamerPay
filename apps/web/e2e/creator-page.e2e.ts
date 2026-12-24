import { expect, test, type Locator, type Page } from '@playwright/test';
import { CODE_COOKIE_NAME } from '@sp/domain';

import { expectNoAxeViolations } from './support/axe';
import { goLive, newCreator, publish, streams } from './support/creator';
import { e2eState, withAdmin } from './support/db';
import type { MockTwitchRecord } from './support/mock-twitch';
import { CHANGES_GAMES } from './support/tags';

/**
 * A streamer's own page, `/c/<handle>` (plan 9.9, T41, design 7.3), in a browser, on the real
 * server and database. The streamers are `STORE_CREATORS` (`support/store-creators.ts`): Maya with
 * a Twitch channel and a picture, Alex with a YouTube channel and none, and Sam, who is suspended.
 * Whoever streams or has videos is made for the check. Twitch's player and YouTube's pictures are
 * the stand-ins of `support/mock-twitch.ts` and `support/mock-youtube.ts`.
 */

const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 375, height: 812 };
const SMALLEST = { width: 320, height: 640 };

const banner = (page: Page) => page.locator('[data-code-banner]');
const avatar = (page: Page) => page.locator('main [data-avatar]');
const cards = (page: Page) => page.locator('main li > a[data-game]');
const codeCookie = async (page: Page) =>
  (await page.context().cookies()).find((cookie) => cookie.name === CODE_COOKIE_NAME);
const address = (page: Page) => {
  const { pathname, search, hash } = new URL(page.url());
  return `${pathname}${search}${hash}`;
};
const sideways = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
/** Every address outside our own site that the page asks for from now on. */
const askedElsewhere = (page: Page, ours: string | undefined): string[] => {
  const elsewhere: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.protocol.startsWith('http') && url.origin !== ours) elsewhere.push(url.href);
  });
  return elsewhere;
};

test('shows who they are, applies their code and leads to the games with it (T41)', async ({
  page,
  baseURL,
}) => {
  const elsewhere = askedElsewhere(page, baseURL);
  await page.setViewportSize(DESKTOP);
  const response = await page.goto('/c/maya?s=profile');
  expect(response?.status()).toBe(200);
  expect(response?.request().redirectedFrom()).toBeNull();

  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Maya');
  await expect(page).toHaveTitle('Maya · StreamerPay');
  await expect(avatar(page)).toHaveAttribute('data-avatar', 'image');
  const picture = avatar(page).locator('img');
  await expect(picture).toHaveAttribute('src', '/c/maya/avatar');
  expect(await picture.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(304);
  const box = await avatar(page).boundingBox();
  expect([box?.width, box?.height]).toEqual([96, 96]);
  await expect(page.getByRole('link', { name: 'twitch.tv/maya' })).toHaveAttribute(
    'href',
    'https://www.twitch.tv/maya',
  );

  // The code applied with the landing's own answer, and its address is still their link.
  await expect(banner(page).getByRole('heading')).toHaveText('Code MAYA applied');
  await expect(banner(page).locator('p')).toHaveText([
    'You get 10% off each game once it’s out.',
    'Maya earns a commission when you buy with code MAYA.',
  ]);
  await expect(banner(page).getByRole('button')).toHaveCount(0);
  expect(await codeCookie(page)).toMatchObject({ value: 'MAYA.profile', expires: -1 });
  expect(address(page)).toBe('/c/maya?s=profile');

  // Three cards in a row, each asking to notify before launch.
  await expect(cards(page)).toHaveCount(3);
  await expect(cards(page).getByText('Notify me', { exact: true })).toHaveCount(3);
  const tops = await cards(page).evaluateAll((links) =>
    links.map((link) => Math.round(link.getBoundingClientRect().top)),
  );
  expect(new Set(tops).size).toBe(1);

  // Its parts in order, under one h1, and no step skipped (design 11).
  expect(
    await page
      .locator('main :is(h1, h2, h3, h4)')
      .evaluateAll((all) => all.map((one) => one.tagName)),
  ).toEqual(['H1', 'H2', 'H2', 'H3', 'H3', 'H3']);
  // She is not live and has no videos, and the page has no place for either.
  await expect(page.locator('[data-live-player], [data-video]')).toHaveCount(0);
  // Nothing plays as the page loads (6.3), and the browser asked our own site for all of it.
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
  expect(elsewhere).toEqual([]);

  await cards(page).first().click();
  await expect(page).toHaveURL(/\/games\/horror\?code=MAYA&s=profile$/);
  await expect(page.locator('[data-price-block]')).toContainText('Code MAYA · 10% off');
  await expect(page.locator('[data-code-note]')).toHaveCount(0);
});

test('is the same page however the handle is typed, with one clean address and a preview', async ({
  page,
  baseURL,
}) => {
  await page.goto('/c/MAYA?s=profile&utm_source=x');
  await expect(banner(page)).toContainText('Code MAYA applied');
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', `${baseURL}/c/maya`);
  const meta = (property: string) =>
    page.locator(`meta[property="${property}"], meta[name="${property}"]`).getAttribute('content');
  expect(await meta('og:title')).toBe('Maya');
  expect(await meta('og:url')).toBe(`${baseURL}/c/maya`);
  // Whoever sees the link in a chat reads that she earns by it, too (T41).
  const said = 'Use code MAYA for 10% off any of our games. Maya earns a commission.';
  expect(await meta('og:description')).toBe(said);
  expect(await meta('description')).toBe(said);
  expect(await meta('twitter:card')).toBe('summary_large_image');
  expect(await meta('og:image')).toBe(`${baseURL}/c/maya/preview`);
  expect(await meta('og:image:alt')).toBe('Maya: code MAYA, 10% off');

  const picture = await page.request.get('/c/maya/preview');
  expect(picture.headers()['content-type']).toBe('image/png');
  expect(picture.headers()['cache-control']).toBe('public, max-age=3600');
  const png = await picture.body();
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1200, 630]);
  expect((await (await page.request.get('/c/alex/preview')).body()).equals(png)).toBe(false);
});

test('plays their stream after a press, and asks Twitch for nothing before it (R8)', async ({
  page,
  baseURL,
}) => {
  const creator = await newCreator();
  const { handle, code } = creator;
  await goLive(creator);
  await streams(creator, 'horror');
  /** Every time the player was opened on their channel. */
  const opened = async () => {
    const response = await fetch(`${e2eState().twitchOrigin}/__mock/record`);
    const { players } = (await response.json()) as MockTwitchRecord;
    return players.filter(({ channel }) => channel === handle);
  };
  const elsewhere = askedElsewhere(page, baseURL);
  await page.setViewportSize(DESKTOP);
  await page.goto(`/c/${handle}`);

  const live = page.getByRole('region', { name: `${handle} is live` });
  const player = page.locator('[data-live-player]');
  await expect(live).toContainText('LIVE');
  await expect(live).toContainText('Playing Horror game on Twitch.');
  await expect(live).toContainText(
    'The player is Twitch’s. It loads when you press “Play stream”, and can set its own cookies.',
  );
  const game = live.getByRole('link', { name: 'Horror game' });
  await expect(game).toHaveAttribute('href', `/games/horror?code=${code}`);
  await expectNoAxeViolations(page);
  const before = await player.boundingBox();
  expect(((before?.width ?? 0) * 9) / 16).toBeCloseTo(before?.height ?? 0, 0);
  // Between the banner and the games (7.3), and as wide as two of the games' three columns.
  const y = async (part: Locator) => (await part.boundingBox())?.y ?? 0;
  expect(await y(banner(page))).toBeLessThan(before?.y ?? 0);
  expect(await y(cards(page).first())).toBeGreaterThan(before?.y ?? 0);
  const second = await cards(page).nth(1).boundingBox();
  const third = await cards(page).nth(2).boundingBox();
  expect(before?.x).toBeCloseTo(second?.x ?? 0, 0);
  expect((before?.x ?? 0) + (before?.width ?? 0)).toBeCloseTo(
    (third?.x ?? 0) + (third?.width ?? 0),
    0,
  );

  // By keyboard, from the words to the button; until it is pressed Twitch has heard nothing.
  await game.focus();
  await page.keyboard.press('Tab');
  await expect(live.getByRole('button', { name: 'Play stream' })).toBeFocused();
  expect(elsewhere).toEqual([]);
  expect(await opened()).toEqual([]);
  await page.keyboard.press('Enter');
  const inside = page.frameLocator('iframe').getByRole('button', { name: `Mute ${handle}` });
  await expect(inside).toBeVisible();
  expect(await opened()).toEqual([{ channel: handle, parent: 'localhost', autoplay: 'true' }]);
  expect(elsewhere.map((url) => new URL(url).origin)).toEqual([e2eState().twitchOrigin]);

  // It stands exactly where its still was, and the keyboard goes on inside it.
  expect(await player.boundingBox()).toEqual(before);
  const frame = page.locator('iframe');
  await expect(frame).toHaveAttribute('title', `${handle} on Twitch`);
  await expect(frame).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(inside).toBeFocused();
  await expectNoAxeViolations(page);
});

test('says who is live over the player on a phone, and nothing once they stop', async ({
  page,
}) => {
  const creator = await newCreator();
  await goLive(creator);
  await page.setViewportSize(PHONE);
  await page.goto(`/c/${creator.handle}`);
  const live = page.getByRole('region', { name: `${creator.handle} is live` });
  // A stream that is not one of our games': the page says no more than that they are live.
  await expect(live).toContainText('Streaming on Twitch.');
  await expect(live.getByRole('link')).toHaveCount(0);
  const words = await live.getByRole('heading').boundingBox();
  const player = await page.locator('[data-live-player]').boundingBox();
  expect(words?.y).toBeLessThan(player?.y ?? 0);
  expect(player?.width).toBe(PHONE.width - 32);
  expect(await sideways(page)).toBe(0);

  await withAdmin(
    (sql) => sql`UPDATE live_status SET is_live = false WHERE creator_id = ${creator.creatorId}`,
  );
  await page.reload();
  await expect(banner(page)).toBeVisible();
  await expect(live).toHaveCount(0);
});

test('shows their latest videos about our games, each a link to YouTube (9.9)', async ({
  page,
  baseURL,
}) => {
  const creator = await newCreator();
  const { handle } = creator;
  await publish(creator, [
    { id: `${handle}_1`, title: 'The oldest', game: 'horror', day: '2025-01-05' },
    { id: `${handle}_2`, title: 'Driving at night', game: 'szr', day: '2025-02-05' },
    { id: `gone_${handle}`, title: null, game: null, day: '2025-03-05' },
    { id: `${handle}_4`, title: 'W'.repeat(100), game: 'cozy', day: '2025-04-05' },
  ]);
  const elsewhere = askedElsewhere(page, baseURL);
  await page.setViewportSize(DESKTOP);
  await page.goto(`/c/${handle}`);
  const section = page.getByRole('region', { name: 'Latest videos' });
  const videos = section.getByRole('link');
  await expect(videos).toHaveCount(3);
  const ids = [`${handle}_4`, `gone_${handle}`, `${handle}_2`];
  expect(await videos.evaluateAll((all) => all.map((one) => one.getAttribute('href')))).toEqual(
    ids.map((id) => `https://www.youtube.com/watch?v=${id}`),
  );
  await expect(videos.nth(1)).toHaveAccessibleName('Untitled video Mar 5, 2025 YouTube');
  await expect(videos.nth(2)).toHaveAccessibleName(
    'Driving at night SZR racing Feb 5, 2025 YouTube',
  );

  // Its picture comes through our own site, and only for a video that the page shows.
  const picture = videos.nth(2).locator('img');
  await picture.scrollIntoViewIfNeeded();
  await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(480);
  const status = async (id: string) =>
    (await page.request.get(`/c/${handle}/videos/${id}`)).status();
  expect(await status(`${handle}_2`)).toBe(200);
  for (const id of [`${handle}_1`, `gone_${handle}`, 'nothing']) {
    expect(await status(id), id).toBe(404);
  }
  expect(elsewhere).toEqual([]);

  // Whatever its title, a card is as tall as the others, in line with the games above.
  const boxes = await videos.evaluateAll((all) =>
    all.map((one) => {
      const { x, y, width, height } = one.getBoundingClientRect();
      return [x, y, width, height].map(Math.round);
    }),
  );
  expect(new Set(boxes.map(([, top, , height]) => `${top} ${height}`)).size).toBe(1);
  expect(boxes[0]?.[0]).toBe(Math.round((await cards(page).first().boundingBox())?.x ?? 0));
  await expectNoAxeViolations(page);

  await page.setViewportSize(SMALLEST);
  expect(await sideways(page)).toBe(0);
  await videos.first().focus();
  expect(await videos.first().evaluate((el) => getComputedStyle(el).boxShadow)).not.toBe('none');
});

test('T11 another streamer’s code stays until the buyer changes it, by keyboard too', async ({
  page,
}) => {
  await page.setViewportSize(PHONE);
  await page.goto('/games/horror?code=ALEX&s=one');
  await page.goto('/c/maya?s=two');
  await expect(banner(page).getByRole('heading')).toHaveText('Your code is still ALEX');
  await expect(banner(page).locator('p')).toHaveText([
    'This page has code MAYA, which takes off the same 10%.',
    'Maya earns a commission when you buy with code MAYA.',
  ]);
  expect(await codeCookie(page)).toMatchObject({ value: 'ALEX.one' });
  // A game opened from here is Maya's link, which asks the same.
  await expect(cards(page).first()).toHaveAttribute('href', '/games/horror?code=MAYA&s=two');

  // In reading order, each with its ring.
  await page.getByRole('link', { name: 'twitch.tv/maya' }).focus();
  const order = [
    page.getByRole('button', { name: 'Use MAYA instead' }),
    ...['horror', 'cozy', 'szr'].map((slug) => page.locator(`main a[data-game="${slug}"]`)),
  ];
  for (const next of order) {
    await page.keyboard.press('Tab');
    await expect(next).toBeFocused();
    expect(await next.evaluate((el) => getComputedStyle(el).boxShadow)).not.toBe('none');
  }
  for (let i = 1; i < order.length; i += 1) await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');

  await expect(banner(page).getByRole('heading')).toHaveText('Code MAYA applied');
  expect(address(page)).toBe('/c/maya?s=two#code');
  await expect(banner(page)).toBeInViewport();
  expect(await codeCookie(page)).toMatchObject({ value: 'MAYA.two' });
  // The keyboard goes on from the banner: to the games.
  await page.waitForLoadState();
  await page.keyboard.press('Tab');
  await expect(cards(page).first()).toBeFocused();
});

test('shows a letter for a channel without a picture, or with one that does not load', async ({
  page,
}) => {
  await page.goto('/c/alex');
  await expect(avatar(page)).toHaveText('A');
  await expect(page.getByRole('link', { name: 'YouTube channel' })).toHaveAttribute(
    'href',
    /^https:\/\/www\.youtube\.com\/channel\/UC/,
  );
  expect((await page.request.get('/c/alex/avatar')).status()).toBe(404);

  await page.route('**/c/maya/avatar', (route) => route.fulfill({ status: 404 }));
  await page.goto('/c/maya');
  await expect(avatar(page)).toHaveAttribute('data-avatar', 'letter');
  await expect(avatar(page)).toHaveText('M');
});

test('there is no page, picture or code for anyone who has none to show (6.2, 9.9)', async ({
  page,
}) => {
  const none = async (handle: string) => {
    const response = await page.goto(`/c/${handle}`);
    expect(response?.status(), handle).toBe(404);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(banner(page)).toHaveCount(0);
    for (const part of ['avatar', 'preview']) {
      expect((await page.request.get(`/c/${handle}/${part}`)).status(), part).toBe(404);
    }
    expect(await codeCookie(page), handle).toBeUndefined();
  };
  for (const handle of ['sam', 'nobody', 'x', '%3Cb%3E']) await none(handle);

  // Theirs goes with their account, and is not there until they agree to the terms (1.7).
  const { creatorId, userId, handle } = await newCreator();
  const set = (status: string) =>
    withAdmin((sql) => sql`UPDATE creators SET status = ${status} WHERE id = ${creatorId}`);
  for (const status of ['suspended', 'closed']) {
    await set(status);
    await none(handle);
  }
  await set('active');
  expect((await page.goto(`/c/${handle}`))?.status()).toBe(200);
  await page.context().clearCookies();
  await withAdmin((sql) => sql`DELETE FROM terms_acceptances WHERE user_id = ${userId}`);
  await none(handle);
});

test(
  'shows the code’s prices once a game is on sale (T9)',
  { tag: CHANGES_GAMES },
  async ({ page }) => {
    await withAdmin((sql) => sql`UPDATE games SET status = 'on_sale' WHERE slug = 'szr'`);
    try {
      await page.goto('/c/maya');
      await expect(banner(page).locator('p').first()).toHaveText('You get 10% off each game.');
      const card = page.locator('main a[data-game="szr"]');
      await expect(card.locator('s')).toHaveText('$12.99');
      await expect(card.locator('[data-price]')).toHaveText('$11.69');
      await expect(page.locator('main a[data-game="horror"] [data-price]')).toHaveCount(0);
    } finally {
      await withAdmin((sql) => sql`UPDATE games SET status = 'announced' WHERE slug = 'szr'`);
    }
  },
);

test('works without JavaScript', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto('/games/horror?code=ALEX');
  await page.goto('/c/maya');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Maya');
  await page.getByRole('button', { name: 'Use MAYA instead' }).click();
  await expect(banner(page)).toContainText('Code MAYA applied');
  await expect(cards(page)).toHaveCount(3);
  await context.close();
});

test('holds the longest name, login and code, and is easy to touch', async ({ browser }) => {
  const { creatorId, handle } = await newCreator();
  const code = `W${Date.now().toString(36).toUpperCase()}`.padEnd(20, 'W');
  await withAdmin(async (sql) => {
    await sql`
      UPDATE channels SET display_name = ${'W'.repeat(100)}, login = ${'w'.repeat(25)}
      WHERE creator_id = ${creatorId}
    `;
    await sql`UPDATE creator_codes SET code = ${code} WHERE creator_id = ${creatorId}`;
  });
  const context = await browser.newContext({ viewport: SMALLEST, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const fits = async () => {
    // After a click the next page can be read before its styles are there.
    await page.waitForLoadState();
    expect(await sideways(page), page.url()).toBe(0);
    const wide = await page
      .locator('main :is(h1, h2, p, a, button)')
      .evaluateAll((all) =>
        all
          .filter((one) => one.getBoundingClientRect().right > window.innerWidth)
          .map((one) => one.textContent),
      );
    expect(wide, page.url()).toEqual([]);
  };
  await page.goto(`/c/${handle}`);
  await expect(banner(page).getByRole('heading')).toHaveText(`Code ${code} applied`);
  await fits();
  // The game's page has the same code in its price block, and the same button when it is another's.
  await cards(page).first().click();
  await expect(page.locator('[data-price-block]')).toContainText(`Code ${code} · 10% off`);
  await fits();
  await context.clearCookies();
  await page.goto('/games/horror?code=ALEX');
  await page.goto(`/games/horror?code=${code}`);
  await expect(page.getByRole('button', { name: `Use ${code} instead` })).toBeVisible();
  await fits();
  await page.goto(`/c/${handle}`);
  await expect(banner(page).getByRole('heading')).toHaveText('Your code is still ALEX');
  await fits();
  const touch = [
    page.getByRole('link', { name: 'twitch.tv/' }),
    page.getByRole('button', { name: `Use ${code} instead` }),
  ];
  for (const target of touch) {
    expect((await target.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  }
  await context.close();
});

for (const theme of ['dark', 'light'] as const) {
  for (const [size, viewport] of Object.entries({
    desktop: DESKTOP,
    phone: PHONE,
    'smallest phone': SMALLEST,
  })) {
    test(`has no accessibility violations (axe, ${theme}, ${size})`, async ({ browser }) => {
      const context = await browser.newContext({ viewport });
      await context.addCookies([
        { name: 'sp_theme', value: theme, domain: 'localhost', path: '/' },
      ]);
      const page = await context.newPage();
      // Their code applied, then in the way of another streamer's.
      for (const [handle, state] of [
        ['alex', 'applied'],
        ['maya', 'other'],
      ] as const) {
        await page.goto(`/c/${handle}`);
        await expect(banner(page)).toHaveAttribute('data-code-banner', state);
        await expectNoAxeViolations(page);
        expect(await sideways(page), handle).toBe(0);
      }
      await context.close();
    });
  }
}
