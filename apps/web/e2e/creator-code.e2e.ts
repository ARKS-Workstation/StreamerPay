import { expect, test, type Page } from '@playwright/test';
import { CODE_COOKIE_NAME } from '@sp/domain';

import { expectNoAxeViolations } from './support/axe';
import { newCreator } from './support/creator';
import { withAdmin } from './support/db';
import { CHANGES_GAMES } from './support/tags';

/**
 * Creator codes in links and in the price block (plan 6.1 step 1, 6.2, T9 to T11, design 7.2) in a
 * browser, on the real server and database. The codes are `STORE_CREATORS` (`support/store-creators.ts`):
 * MAYA and her old code, ALEX, and SAM, who is suspended.
 */

const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 375, height: 812 };

const block = (page: Page) => page.locator('[data-price-block]');
const applied = (page: Page) =>
  page.locator('[data-creator-code]').getAttribute('data-creator-code');
const field = (page: Page) => page.getByRole('textbox', { name: 'Creator code' });
const apply = (page: Page) => block(page).getByRole('button', { name: 'Apply' });
const removeCode = (page: Page) => page.getByRole('button', { name: 'Remove code' });
const codeCookie = async (page: Page) =>
  (await page.context().cookies()).find((cookie) => cookie.name === CODE_COOKIE_NAME);
const address = (page: Page) => {
  const { pathname, search, hash } = new URL(page.url());
  return `${pathname}${search}${hash}`;
};

/**
 * MAYA applies at $26.99, and there is no field that anything could fill with another code: the
 * notify-me form's own is for an address.
 */
async function expectMaya(page: Page, off = '$26.99'): Promise<void> {
  await expect(block(page)).toContainText('Code MAYA · 10% off');
  await expect(block(page).locator('[data-price]')).toHaveText(off);
  await expect(removeCode(page)).toBeVisible();
  await expect(page.getByText('Have a creator code?')).toHaveCount(0);
  await expect(page.locator('main input:not([type="hidden"], [type="email"])')).toHaveCount(0);
}

test('a streamer’s link applies its code, and its address keeps it (T10)', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  const response = await page.goto('/games/horror?code=maya&s=intro');
  expect(response?.status()).toBe(200);
  // The landing's own answer sets the cookie: no second request to lose the code on.
  expect(response?.request().redirectedFrom()).toBeNull();
  await expectMaya(page);
  await expect(block(page).locator('s')).toHaveText('$29.99');
  await expect(block(page).locator('[data-price]')).toHaveClass(/t-mono-xl/);
  await expect(block(page).locator('[data-list-price]')).toHaveClass(/t-mono/);
  // Copied from the address bar it is still that streamer's link.
  expect(address(page)).toBe('/games/horror?code=maya&s=intro');
  // First-party, out of reach of scripts, gone with the browser; the code and tag and no more.
  expect(await codeCookie(page)).toMatchObject({
    value: 'MAYA.intro',
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    path: '/',
    expires: -1,
  });

  // It stays for the visit: on a reload, on the other games, and on the way there from the home.
  await page.reload();
  await expectMaya(page);
  await page.goto('/');
  await page.locator('#games a[data-game="cozy"]').click();
  await expect(page).toHaveURL(/\/games\/cozy$/);
  await expectMaya(page, '$8.99');
  await expect(block(page).locator('s')).toHaveText('$9.99');
});

test(
  'the code’s price is on the cards once a game is on sale (T9)',
  { tag: CHANGES_GAMES },
  async ({ page }) => {
    await withAdmin((sql) => sql`UPDATE games SET status = 'on_sale' WHERE slug = 'szr'`);
    try {
      await page.goto('/games/szr?code=MAYA_OLD');
      await expect(block(page)).toContainText('Code MAYA_OLD · 10% off');
      await page.goto('/');
      const card = page.locator('#games a[data-game="szr"]');
      await expect(card.locator('s')).toHaveText('$12.99');
      await expect(card.locator('[data-price]')).toHaveText('$11.69');
      // Struck out in text-3, before the price that is paid.
      const colours = await card.evaluate((el) => {
        const probe = document.createElement('i');
        probe.style.color = 'var(--sp-text-3)';
        el.append(probe);
        const list = el.querySelector('s');
        return [list && getComputedStyle(list).color, getComputedStyle(probe).color];
      });
      expect(colours[0]).toBe(colours[1]);
      // A game that is not on sale yet shows no price at all.
      await expect(page.locator('#games a[data-game="horror"] [data-price]')).toHaveCount(0);
    } finally {
      await withAdmin((sql) => sql`UPDATE games SET status = 'announced' WHERE slug = 'szr'`);
    }
  },
);

test('“Remove code” takes it off by keyboard, and it stays off (T11)', async ({ page }) => {
  await page.goto('/games/horror?code=MAYA');
  await removeCode(page).focus();
  await page.keyboard.press('Enter');
  await expect(block(page).locator('[data-price]')).toHaveText('$29.99');
  // Back on the page's clean address, so that a reload does not follow the link again.
  expect(address(page)).toBe('/games/horror#price');
  await expect(block(page)).toBeInViewport();
  await expect(block(page).locator('s')).toHaveCount(0);
  expect(await codeCookie(page)).toBeUndefined();
  // The keyboard goes on from the price, where the address led once the page had loaded: the next
  // thing is the way to enter another code.
  await page.waitForLoadState();
  await page.keyboard.press('Tab');
  await expect(page.getByText('Have a creator code?')).toBeFocused();
  await page.reload();
  expect(await applied(page)).toBe('');
});

test('“Have a creator code?” opens a field that takes a code by keyboard', async ({ page }) => {
  await page.goto('/games/horror');
  await expect(field(page)).toBeHidden();
  await page.getByText('Have a creator code?').focus();
  await page.keyboard.press('Enter');
  await expect(field(page)).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(field(page)).toBeFocused();

  // An unknown code comes back as it was written, says so, and has the cursor.
  await page.keyboard.type('mayaa');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/games\/horror\?typed=mayaa#creator-code$/);
  await expect(field(page)).toBeFocused();
  await expect(field(page)).toHaveValue('mayaa');
  await expect(field(page)).toHaveAttribute('aria-invalid', 'true');
  await expect(field(page)).toHaveAccessibleDescription(
    'That code doesn’t exist. Check the spelling.',
  );
  expect(await codeCookie(page)).toBeUndefined();
  // Error text is there at once (6.3).
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);

  await field(page).fill(' maya ');
  await apply(page).click();
  await expect(block(page)).toContainText('Code MAYA · 10% off');
  expect(address(page)).toBe('/games/horror#price');
  expect(await codeCookie(page)).toMatchObject({ value: 'MAYA', expires: -1 });
  // A typed code gives way to a link's.
  await page.goto('/games/horror?code=ALEX');
  await expect(block(page)).toContainText('Code ALEX · 10% off');
});

test('T11 another streamer’s link leaves the code until the buyer changes it', async ({ page }) => {
  await page.goto('/games/horror?code=MAYA&s=one');
  await page.goto('/games/cozy?code=alex&s=two');
  await expectMaya(page, '$8.99');
  const note = page.locator('[data-code-note="other"]');
  await expect(note).toContainText('This link has code ALEX. Yours is still MAYA.');
  expect(await codeCookie(page)).toMatchObject({ value: 'MAYA.one' });

  // The same streamer's own links do change it, silently.
  await page.goto('/games/horror?code=maya_old&s=three');
  await expect(block(page)).toContainText('Code MAYA_OLD · 10% off');
  await expect(page.locator('[data-code-note]')).toHaveCount(0);

  await page.goto('/games/cozy?code=alex&s=two');
  await page.getByRole('button', { name: 'Use ALEX instead' }).press('Enter');
  await expect(block(page)).toContainText('Code ALEX · 10% off');
  expect(address(page)).toBe('/games/cozy?code=ALEX&s=two#price');
  expect(await codeCookie(page)).toMatchObject({ value: 'ALEX.two' });
  await expect(page.locator('[data-code-note]')).toHaveCount(0);
});

test('T11 while a link’s code applies, no other can be posted either', async ({ page }) => {
  await page.goto('/games/horror?code=MAYA');
  // What a coupon extension could do from inside the page.
  const answer = await page.evaluate(async () => {
    const response = await fetch('/code/apply', {
      method: 'POST',
      redirect: 'manual',
      body: new URLSearchParams({ code: 'ALEX', returnTo: '/games/horror' }),
    });
    return [response.type, document.cookie.includes('sp_code')];
  });
  expect(answer).toEqual(['opaqueredirect', false]);
  expect(await codeCookie(page)).toMatchObject({ value: 'MAYA.' });
  await page.goto('/games/horror');
  await expectMaya(page);
});

test('a link with an unknown or suspended code says so and changes nothing (6.2)', async ({
  page,
}) => {
  for (const code of ['NOBODY', 'SAM']) {
    await page.goto(`/games/horror?code=${code}`);
    expect(await applied(page), code).toBe('');
    await expect(field(page)).toBeVisible();
    await expect(field(page)).toHaveValue(code);
    await expect(block(page)).toContainText('That code doesn’t exist. Check the spelling.');
    await expect(block(page).locator('[data-price]')).toHaveText('$29.99');
    expect(await codeCookie(page), code).toBeUndefined();
  }
  await page.goto('/games/horror?code=MAYA');
  for (const code of ['NOBODY', 'SAM']) {
    await page.goto(`/games/horror?code=${code}`);
    await expectMaya(page);
    await expect(block(page)).toContainText(
      'The code in this link doesn’t exist. Code MAYA still applies.',
    );
  }
});

test('a code stops applying when its streamer is suspended (6.2)', async ({ page }) => {
  const { creatorId, code } = await newCreator();
  await page.goto(`/games/horror?code=${code}`);
  await expect(block(page)).toContainText(`Code ${code} · 10% off`);
  await withAdmin((sql) => sql`UPDATE creators SET status = 'suspended' WHERE id = ${creatorId}`);
  await page.goto('/games/horror');
  await expect(block(page).locator('[data-price]')).toHaveText('$29.99');
  await expect(block(page).locator('s')).toHaveCount(0);
  // And it holds no place against another link.
  await page.goto('/games/horror?code=MAYA');
  await expectMaya(page);
});

test('works without JavaScript', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto('/games/horror?code=MAYA');
  await expect(block(page)).toContainText('Code MAYA · 10% off');
  await removeCode(page).click();
  await expect(block(page).locator('[data-price]')).toHaveText('$29.99');
  await page.getByText('Have a creator code?').click();
  await field(page).fill('nope');
  await apply(page).click();
  await expect(block(page)).toContainText('That code doesn’t exist. Check the spelling.');
  await field(page).fill('alex');
  await apply(page).click();
  await expect(block(page)).toContainText('Code ALEX · 10% off');
  await context.close();
});

test('on a phone the bar shows the price with the code', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await page.goto('/games/horror?code=MAYA');
  await page.locator('#studio-title').scrollIntoViewIfNeeded();
  const bar = page.locator('[data-game-bar]');
  await expect(bar).toBeVisible();
  await expect(bar.locator('s')).toHaveText('$29.99');
  await expect(bar.locator('[data-price]')).toHaveText('$26.99');
  expect((await bar.boundingBox())?.height).toBeLessThanOrEqual(72);
});

for (const theme of ['dark', 'light'] as const) {
  for (const [size, viewport] of Object.entries({
    desktop: DESKTOP,
    phone: PHONE,
    'smallest phone': { width: 320, height: 640 },
  })) {
    test(`has no accessibility violations (axe, ${theme}, ${size})`, async ({ browser }) => {
      const context = await browser.newContext({ viewport });
      await context.addCookies([
        { name: 'sp_theme', value: theme, domain: 'localhost', path: '/' },
      ]);
      const page = await context.newPage();
      // Every state of the price block, in turn.
      for (const path of [
        '/games/horror?typed=MAYAA',
        '/games/horror?code=MAYA_OLD',
        '/games/horror?code=ALEX',
        '/games/horror?code=NOBODY',
      ]) {
        await page.goto(path);
        await expectNoAxeViolations(page);
        const sideways = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(sideways, path).toBe(0);
      }
      await context.close();
    });
  }
}
