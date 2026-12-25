import { randomInt } from 'node:crypto';

import { expect, test, type Browser, type Page } from '@playwright/test';
import { seedOrder } from '@sp/db/fixtures';

import { expectNoAxeViolations } from './support/axe';
import { signedIn, withAdmin } from './support/db';
import { openUntil, whileOnSale } from './support/game';
import { press } from './support/press';
import { CHANGES_GAMES } from './support/tags';

/**
 * The checkout of somebody who is signed in (plan 6.1 step 3, design 7.2 Checkout steps), on the real
 * server and database.
 */

const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 375, height: 812 };

const heading = (page: Page) => page.getByRole('heading', { level: 1 });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const order = (page: Page) => page.getByRole('complementary', { name: 'Your order' });

/** An account that nobody else in the checks has, signed in. */
async function newBuyer(browser: Browser, options: Parameters<Browser['newContext']>[0] = {}) {
  const email = `buyer.${randomInt(1e9)}@example.com`;
  const [user] = await withAdmin(
    (sql) => sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `,
  );
  const id = user?.id ?? '';
  const context = await signedIn(browser, id, 'email_code', { viewport: DESKTOP, ...options });
  return { id, email, context, page: await context.newPage() };
}

test.describe('buying a game', { tag: CHANGES_GAMES }, () => {
  test('AT-27 whoever has the game is led to their library, and asked for nothing', async ({
    browser,
  }) => {
    const { id, email, context, page } = await newBuyer(browser, { viewport: PHONE });
    await withAdmin((sql) => seedOrder(sql, { buyer: { userId: id } }));
    await whileOnSale('horror', async () => {
      await openUntil(page, () => page.goto('/checkout/horror'), '[data-checkout-step="owned"]');
      await expect(heading(page)).toHaveText('You already have Horror game');
      await expect(page.locator('main')).toContainText(
        `It’s in your library, as ${email}. Nothing was charged.`,
      );
      await expect(page.getByRole('link', { name: 'Go to your library' })).toHaveAttribute(
        'href',
        '/library',
      );
      await expect(page.locator('[data-price]')).toHaveCount(0);
      await expect(page.locator('main').getByRole('textbox')).toHaveCount(0);
      await expectNoAxeViolations(page);
      // A present for somebody else is bought with their own address.
      await press(button(page, 'Use another email'));
      await expect(heading(page)).toHaveText('What’s your email?');
      await expect(order(page).locator('[data-price]')).toHaveText('$29.99');
    });
    await context.close();
  });
});
