import { expect, test, type Page } from '@playwright/test';
import { seedOrder } from '@sp/db/fixtures';

import { expectNoAxeViolations } from './support/axe';
import { newCreator, type E2eCreator } from './support/creator';
import { signedIn, withAdmin } from './support/db';
import { openUntil, whileOnSale, whilePaused } from './support/game';
import { CHANGES_GAMES } from './support/tags';

/**
 * Buying from a game's page (plan 6.1 step 1, 6.2, design 7.2 Price block and Buy button): the
 * price that is paid, the streamer it supports, and everybody who cannot buy it right now, or not
 * with that code. On the real server and database, with a stand-in for Stripe.
 */

const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 375, height: 812 };

const offer = (page: Page) => page.locator('[data-offer]');
const price = (page: Page) => offer(page).locator('[data-price]');
const buy = (page: Page, name: string | RegExp = /^Buy for /) =>
  offer(page).getByRole('link', { name });
const order = (page: Page) => page.getByRole('complementary', { name: 'Your order' });

/** Opens a page once the store sells the game: another check may just have paused it. */
const openSelling = (page: Page, path: string) =>
  openUntil(page, () => page.goto(path), '[data-buy="open"], [data-buy="owned"]');

test.describe('a game on sale', { tag: CHANGES_GAMES }, () => {
  test('Buy names the price that is paid and leads to the checkout, by keyboard alone', async ({
    page,
  }) => {
    await page.setViewportSize(DESKTOP);
    await whileOnSale('horror', async () => {
      await openSelling(page, '/games/horror?code=MAYA&s=video-1');
      await expect(price(page)).toHaveText('$26.99');
      await expect(offer(page).locator('[data-supporting]')).toHaveText('Supporting: MAYA');
      await expect(offer(page).locator('[data-notify]')).toHaveCount(0);
      // What it needs, said before anybody pays (Buyer Terms 11.5).
      await expect(offer(page).getByRole('list', { name: 'What the game needs' })).toContainText(
        'up to 3 at a time',
      );
      await expectNoAxeViolations(page);

      const button = buy(page, 'Buy for $26.99');
      const box = await button.boundingBox();
      expect(box?.height).toBe(48);
      // Pressed, it changes its colour and nothing else: a price never moves (design 6.3).
      const looks = () =>
        button.evaluate((el) => {
          const { backgroundColor, transform } = getComputedStyle(el);
          return { backgroundColor, still: new DOMMatrixReadOnly(transform).isIdentity };
        });
      const before = await looks();
      await button.hover();
      await page.mouse.down();
      await expect
        .poll(async () => (await looks()).backgroundColor)
        .not.toBe(before.backgroundColor);
      expect((await looks()).still).toBe(true);
      expect(await button.boundingBox()).toEqual(box);
      await page.mouse.move(0, 0);
      await page.mouse.up();

      // The code goes, and the price with it.
      await offer(page).getByRole('button', { name: 'Remove code' }).focus();
      await page.keyboard.press('Enter');
      await expect(buy(page)).toHaveText('Buy for $29.99');
      await expect(offer(page).locator('[data-supporting]')).toHaveCount(0);
      expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
      // From the price, where the address led: the code field's button, then Buy.
      await page.waitForLoadState();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      await expect(buy(page)).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(/\/checkout\/horror$/);
      await expect(order(page).locator('[data-price]')).toHaveText('$29.99');
    });
  });

  test('a link’s code goes along to the checkout, and on a phone the bar has the button', async ({
    page,
  }) => {
    await page.setViewportSize(PHONE);
    await whileOnSale('horror', async () => {
      await openSelling(page, '/games/horror?code=MAYA');
      const bar = page.locator('[data-game-bar]');
      await expect(bar).toBeHidden();
      await page.locator('#studio-title').scrollIntoViewIfNeeded();
      await expect(bar).toContainText('$26.99');
      await bar.getByRole('link', { name: 'Buy', exact: true }).click();
      await expect(page).toHaveURL(/\/checkout\/horror$/);
      await expect(order(page).locator('[data-price]')).toHaveText('$26.99');
      await expect(order(page).locator('[data-supporting]')).toHaveText('Supporting: MAYA');
    });
  });

  test('AT-25 a signed-in streamer cannot apply their own code, however it comes', async ({
    browser,
  }) => {
    const streamer = await newCreator();
    const { code, handle } = streamer;
    const context = await signedIn(browser, streamer.userId, 'twitch', { viewport: DESKTOP });
    const page = await context.newPage();
    const own = 'You can’t use your own code.';
    const cookies = async () => (await context.cookies()).map(({ name }) => name);
    const codeCookie = '__Host-sp_code';
    await whileOnSale('horror', async () => {
      // Typed.
      await openSelling(page, '/games/horror');
      await page.getByText('Have a creator code?').click();
      await page.getByRole('textbox', { name: 'Creator code' }).fill(code.toLowerCase());
      await page.keyboard.press('Enter');
      const field = page.getByRole('textbox', { name: 'Creator code' });
      await expect(field).toHaveAccessibleDescription(own);
      await expect(field).toBeFocused();
      await expect(buy(page)).toHaveText('Buy for $29.99');
      expect(await cookies()).not.toContain(codeCookie);

      // By their own link, and from their own page, which says what it does for their viewers.
      await page.goto(`/games/horror?code=${code}`);
      await expect(offer(page).locator('[data-code-note="own"]')).toContainText(own);
      await expect(buy(page)).toHaveText('Buy for $29.99');
      await page.goto(`/c/${handle}`);
      const banner = page.locator('[data-code-banner]');
      await expect(banner).toHaveAttribute('data-code-banner', 'own');
      await expect(banner).toContainText(own.replace('.', ''));
      await expect(banner.getByRole('button')).toHaveCount(0);
      expect(await cookies()).not.toContain(codeCookie);
      await page.goto('/checkout/horror');
      await expect(order(page).locator('[data-price]')).toHaveText('$29.99');

      // Another streamer's works for them as for anybody.
      await page.goto('/games/horror?code=ALEX');
      await expect(buy(page)).toHaveText('Buy for $26.99');
      await page.goto(`/games/horror?code=${code}`);
      await expect(offer(page).locator('[data-code-note="own"]')).toContainText(
        'Code ALEX still applies.',
      );
      await expect(buy(page)).toHaveText('Buy for $26.99');
    });
    await context.close();
  });

  test('AT-25 their own code from before they signed in gives them no discount either', async ({
    browser,
  }) => {
    const streamer: E2eCreator = await newCreator();
    const context = await signedIn(browser, streamer.userId, 'twitch', { viewport: DESKTOP });
    const session = (await context.cookies()).filter(({ name }) => name === '__Host-sp_session');
    await context.clearCookies({ name: '__Host-sp_session' });
    const page = await context.newPage();
    await whileOnSale('horror', async () => {
      await openSelling(page, `/games/horror?code=${streamer.code}`);
      await expect(buy(page)).toHaveText('Buy for $26.99');
      await context.addCookies(session);
      await page.goto('/checkout/horror');
      await expect(order(page).locator('[data-price]')).toHaveText('$29.99');
      await expect(order(page).locator('[data-code-note="own"]')).toHaveText(
        'You can’t use your own code.',
      );
      await page.goto('/games/horror');
      await expect(buy(page)).toHaveText('Buy for $29.99');
      await expect(offer(page).locator('[data-code-note="own"]')).toContainText(
        `Everyone else gets 10% off with ${streamer.code}.`,
      );
    });
    await context.close();
  });

  test('AT-27 whoever has bought it is led to their library, and sold nothing', async ({
    browser,
  }) => {
    const { buyerUserId } = await withAdmin((sql) => seedOrder(sql, { game: 'horror' }));
    const context = await signedIn(browser, buyerUserId, 'email_code', { viewport: PHONE });
    const page = await context.newPage();
    await whileOnSale('horror', async () => {
      await openSelling(page, '/games/horror?code=MAYA');
      await expect(offer(page).getByRole('link', { name: 'In your library' })).toHaveAttribute(
        'href',
        '/library',
      );
      await expect(buy(page)).toHaveCount(0);
      // The price without a code, which would be for nothing here.
      await expect(price(page)).toHaveText('$29.99');
      await expect(offer(page)).not.toContainText('MAYA');
      await page.locator('#studio-title').scrollIntoViewIfNeeded();
      await page.waitForTimeout(200);
      await expect(page.locator('[data-game-bar]')).toHaveCount(0);
      await expectNoAxeViolations(page);
      // Their other games are not theirs yet.
      await whileOnSale('cozy', async () => {
        await openSelling(page, '/games/cozy');
        await expect(buy(page)).toHaveText('Buy for $8.99');
      });
    });
    await context.close();
  });

  test('a founder’s switch pauses the sales, and says so wherever somebody would buy', async ({
    page,
  }) => {
    await page.setViewportSize(PHONE);
    await whileOnSale('horror', async () => {
      await openSelling(page, '/games/horror');
      await whilePaused('horror', async () => {
        await openUntil(page, () => page.goto('/games/horror'), '[data-buy="paused"]');
        const button = offer(page).getByRole('button', { name: 'Buy for $29.99' });
        await expect(button).toHaveAttribute('aria-disabled', 'true');
        await expect(button).toHaveAccessibleDescription(
          'Sales are paused for a moment. Try again soon.',
        );
        await button.click({ force: true });
        await expect(page).toHaveURL(/\/games\/horror$/);
        // As wide as the one that works.
        const wide = async () => (await offer(page).locator('[data-buy]').boundingBox())?.width;
        expect((await button.boundingBox())?.width).toBe(await wide());
        await page.locator('#studio-title').scrollIntoViewIfNeeded();
        await expect(page.locator('[data-game-bar]')).toContainText('Sales are paused');
        await expect(page.locator('a[href*="/checkout/"]')).toHaveCount(0);

        await openUntil(page, () => page.goto('/checkout/horror'), '[data-checkout-step="paused"]');
        await expect(page.getByRole('heading', { level: 1 })).toHaveText(
          'Sales are paused for a moment',
        );
        await expect(page.locator('main')).toContainText('Nothing was charged. Try again soon.');
        // Nobody is asked for an address that they could do nothing with.
        await expect(page.getByRole('textbox')).toHaveCount(0);
        await expectNoAxeViolations(page);
        await page.getByRole('link', { name: 'Back to Horror game' }).click();
        await expect(page).toHaveURL(/\/games\/horror$/);
      });
      await openUntil(page, () => page.goto('/checkout/horror'), '[data-sign-in]');
      await expect(page.getByRole('textbox', { name: 'Email' })).toBeVisible();
    });
  });

  test('works without JavaScript', async ({ browser }) => {
    const context = await browser.newContext({ javaScriptEnabled: false });
    const page = await context.newPage();
    await whileOnSale('horror', async () => {
      await openSelling(page, '/games/horror?code=MAYA');
      await buy(page).click();
      await expect(page).toHaveURL(/\/checkout\/horror$/);
      await expect(order(page).locator('[data-price]')).toHaveText('$26.99');
    });
    await context.close();
  });
});
