import { expect, test, type Page } from '@playwright/test';

import { moneyPitch } from '../storefront/pitch';
import { expectNoAxeViolations } from './support/axe';
import { withAdmin } from './support/db';

/**
 * The storefront home (design 7.3, 7.2 Game card) in a browser, on the real server and database:
 * one display line and a sub-line, the three game cards from `games` (Coming soon and Notify me
 * before launch, the price once on sale), the "For streamers" band with the money pitch and its one
 * button to `/join`, no carousel or pop-up, and axe in both themes at both widths.
 */

const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 375, height: 812 };
const SLUGS = ['horror', 'cozy', 'szr'];

const cards = (page: Page) => page.locator('#games li > a');

// One test puts a game on sale that the others read as coming soon: one at a time, in order.
test.describe.configure({ mode: 'default' });

test('shows the line, the three games before launch, and the pitch with its one button', async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP);
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Three games from one small studio.',
  );
  await expect(page.locator('h1')).toHaveClass(/t-display/);
  await expect(page.locator('h1 + p')).toHaveClass(/t-body-lg/);

  // The cards, in order, each one link to its game page with Coming soon and Notify me.
  await expect(cards(page)).toHaveCount(3);
  for (const [index, slug] of SLUGS.entries()) {
    const card = cards(page).nth(index);
    await expect(card).toHaveAttribute('href', `/games/${slug}`);
    await expect(card).toHaveAttribute('data-game', slug);
    await expect(card.getByText('Coming soon', { exact: true })).toBeVisible();
    await expect(card.getByText('Notify me', { exact: true })).toBeVisible();
    await expect(card.locator('[data-price]')).toHaveCount(0);
    await expect(card.getByRole('img', { name: 'Windows' })).toBeVisible();
    // The capsule is 3:4.
    const box = await card.locator('[data-placeholder]').boundingBox();
    expect(Math.abs((box?.width ?? 0) / (box?.height ?? 1) - 3 / 4)).toBeLessThan(0.01);
  }
  // "Coming soon" is in the game's own colour; the cards sit in one row.
  const colours = await cards(page).evaluateAll((links) =>
    links.map((link) => {
      const chip = [...link.querySelectorAll('span')].find((s) => s.textContent === 'Coming soon');
      return chip ? getComputedStyle(chip).color : '';
    }),
  );
  expect(new Set(colours).size).toBe(3);
  const tops = await cards(page).evaluateAll((links) =>
    links.map((link) => Math.round(link.getBoundingClientRect().top)),
  );
  expect(new Set(tops).size).toBe(1);

  // The band: the pitch from config and the page's only sign-in button, to /join.
  const band = page.getByRole('region', { name: 'For streamers' });
  await expect(band.locator('p')).toHaveText(moneyPitch());
  await expect(band.getByRole('link')).toHaveCount(1);
  const signIn = page.getByRole('link', { name: 'Sign in with Twitch or YouTube' });
  await expect(signIn).toHaveCount(1);
  await expect(signIn).toHaveAttribute('href', '/join');

  // No carousel, no pop-up.
  await page.waitForTimeout(500);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('[aria-roledescription="carousel"]')).toHaveCount(0);

  // The chip is the system's size: 24px high, on the 4px grid.
  const chip = cards(page).first().getByText('Coming soon', { exact: true });
  expect((await chip.boundingBox())?.height).toBe(24);
  // The band meets the footer on one 1px line.
  expect(await band.evaluate((el) => getComputedStyle(el).borderBottomWidth)).toBe('0px');
});

test('the header’s Games link takes the keyboard to the cards', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Games' }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#games$/);
  // The next Tab goes to the first card, not back to the header.
  await page.keyboard.press('Tab');
  await expect(cards(page).first()).toBeFocused();
  // From another page too.
  await page.goto('/no-such-page');
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Games' }).click();
  await expect(page).toHaveURL(/\/#games$/);
  await expect(page.locator('#games')).toBeInViewport();
});

test('a card is one link: the focus ring wraps it, and a pointer lifts it', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await page.goto('/');
  const first = cards(page).first();
  await first.focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(first).toBeFocused();
  const ring = await first.evaluate((link) => getComputedStyle(link).boxShadow);
  expect(ring).not.toBe('none');
  const border = () => first.evaluate((link) => getComputedStyle(link).borderColor);
  const before = await border();
  await first.hover();
  await expect.poll(border).not.toBe(before);
});

test('stacks the cards on a phone', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await page.goto('/');
  const lefts = await cards(page).evaluateAll((links) =>
    links.map((link) => Math.round(link.getBoundingClientRect().left)),
  );
  expect(new Set(lefts).size).toBe(1);
  const tops = await cards(page).evaluateAll((links) =>
    links.map((link) => link.getBoundingClientRect().top),
  );
  expect([...tops].sort((a, b) => a - b)).toEqual(tops);
});

test('shows the price and the platforms once a game is on sale', async ({ page }) => {
  await withAdmin(
    (sql) =>
      sql`UPDATE games SET status = 'on_sale', platforms = ARRAY['windows', 'mac'] WHERE slug = 'cozy'`,
  );
  try {
    await page.setViewportSize(DESKTOP);
    await page.goto('/');
    const cozy = page.locator('#games a[data-game="cozy"]');
    await expect(cozy.locator('[data-price]')).toHaveText('$9.99');
    await expect(cozy.locator('[data-price]')).toHaveClass(/t-mono/);
    await expect(cozy.getByText('Coming soon')).toHaveCount(0);
    await expect(cozy.getByRole('img', { name: 'macOS' })).toBeVisible();
    await expect(
      page.locator('#games a[data-game="horror"]').getByText('Coming soon'),
    ).toBeVisible();
  } finally {
    await withAdmin(
      (sql) =>
        sql`UPDATE games SET status = 'announced', platforms = ARRAY['windows'] WHERE slug = 'cozy'`,
    );
  }
});

for (const theme of ['dark', 'light'] as const) {
  for (const [size, viewport] of Object.entries({ desktop: DESKTOP, phone: PHONE })) {
    test(`has no accessibility violations (axe, ${theme}, ${size})`, async ({ browser }) => {
      const context = await browser.newContext({ viewport });
      await context.addCookies([
        { name: 'sp_theme', value: theme, domain: 'localhost', path: '/' },
      ]);
      const page = await context.newPage();
      await page.goto('/');
      await expectNoAxeViolations(page);
      await context.close();
    });
  }
}
