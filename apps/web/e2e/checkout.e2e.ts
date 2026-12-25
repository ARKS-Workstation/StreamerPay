import { randomInt } from 'node:crypto';

import { expect, test, type Browser, type Page } from '@playwright/test';
import { seedOrder } from '@sp/db/fixtures';

import { expectNoAxeViolations } from './support/axe';
import { e2eState, signedIn, withAdmin } from './support/db';
import { askForCode, codeFor, onOwnNetwork } from './support/email-code';
import { openUntil, whileOnSale, withBuilds } from './support/game';
import { press } from './support/press';
import { CHANGES_GAMES } from './support/tags';

/**
 * From the summary to Stripe's payment page and back (plan 6.1 steps 3 to 6, design 7.2 Checkout
 * steps), on the real server and database, with the stand-in for Stripe and its own payment page.
 */

const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 375, height: 812 };

const SUMMARY = '[data-checkout-step="summary"]';
const heading = (page: Page) => page.getByRole('heading', { level: 1 });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const goOn = (page: Page) => button(page, 'Continue to payment');
const lives = (page: Page, where: string) => page.getByRole('radio', { name: where });
const box = (page: Page) => page.getByRole('checkbox');
const order = (page: Page) => page.getByRole('complementary', { name: 'Your order' });
const notice = (page: Page) => page.locator('[data-checkout-notice]');

const EU_UK = 'In the EU or the UK';
const ELSEWHERE = 'Somewhere else';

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

const ordersOf = (userId: string) =>
  withAdmin(
    (sql) => sql<
      {
        status: string;
        price: string;
        attempt: number;
        consent: Date | null;
        page: string | null;
        withdrawal: { version: string } | null;
      }[]
    >`
      SELECT status, price_cents::text AS price, checkout_attempt AS attempt,
             withdrawal_consent_at AS consent, stripe_checkout_session_id AS page,
             snapshot->'withdrawal' AS withdrawal
      FROM orders WHERE buyer_user_id = ${userId} ORDER BY created_at, id
    `,
  );

/** Whether the page is the stand-in's, where a buyer would pay at Stripe. */
const onPaymentPage = async (page: Page) => {
  await page.waitForURL(`${e2eState().stripeOrigin}/c/pay/**`);
  await expect(heading(page)).toHaveText('Pay');
};

test.describe('the last step before the payment', { tag: CHANGES_GAMES }, () => {
  test('a new buyer goes from a streamer’s link to the payment page, by keyboard alone', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: DESKTOP });
    await onOwnNetwork(context);
    const page = await context.newPage();
    const email = `new.buyer.${randomInt(1e9)}@example.com`;
    await whileOnSale('horror', async () => {
      await openUntil(
        page,
        () => page.goto('/games/horror?code=MAYA&s=video-7'),
        '[data-buy="open"]',
      );
      await page.getByRole('link', { name: 'Buy for $26.99' }).press('Enter');
      await askForCode(page, email);
      await page.keyboard.type(await codeFor(email));

      await expect(heading(page)).toHaveText('Check your order');
      const step = page.locator(SUMMARY);
      await expect(step).toContainText('Step 3 of 3');
      await expect(step).toContainText(`Your receipt goes to ${email}.`);
      await expect(order(page)).toContainText('Supporting: MAYA');
      await expect(order(page).locator('[data-price]')).toHaveText('$26.99');
      // Nothing for a coupon extension to fill in (T11), and nothing chosen for anybody.
      await expect(page.getByRole('textbox')).toHaveCount(0);
      await expect(page.locator('input:checked')).toHaveCount(0);
      await expect(box(page)).toBeHidden();
      await expect(step).toContainText(
        'By continuing you agree to the Buyer Terms, the Refund Policy and the Game Licence.',
      );
      await expectNoAxeViolations(page);

      // Without an answer nothing is sent, and the question says so.
      await goOn(page).press('Enter');
      const question = page.getByRole('group', { name: 'Where do you live?' });
      await expect(question).toHaveAccessibleDescription(/Choose one to continue\.$/);
      await expect(lives(page, EU_UK)).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await expect(lives(page, ELSEWHERE)).toBeChecked();
      await expect(question).not.toHaveAccessibleDescription(/Choose one/);
      await goOn(page).press('Enter');
      await onPaymentPage(page);
      await expect(page.locator('main')).toContainText('$26.99');
      await expect(page.locator('main')).toContainText(email);
      // Back from there leads to the summary, not to the page in between, and its button works.
      await page.goBack();
      await expect(heading(page)).toHaveText('Check your order');
      await expect(goOn(page)).not.toHaveAttribute('aria-busy', 'true');
    });
    await context.close();
  });

  test('buyers in the EU and the UK ask for the download by a box that is never ticked', async ({
    browser,
  }) => {
    const { id, context, page } = await newBuyer(browser, { viewport: PHONE });
    await whileOnSale('horror', async () => {
      await openUntil(page, () => page.goto('/checkout/horror'), SUMMARY);
      await lives(page, EU_UK).check();
      await expect(box(page)).toBeVisible();
      await expect(box(page)).not.toBeChecked();
      await expect(box(page)).toHaveAccessibleName(
        /^I want the download to be available now, before my 14 days to withdraw are over\./,
      );
      await expect(page.getByRole('link', { name: 'Your right to withdraw' })).toHaveAttribute(
        'href',
        '/terms/withdrawal#s5',
      );
      await expectNoAxeViolations(page);

      await press(goOn(page));
      await expect(box(page)).toBeFocused();
      await expect(box(page)).toHaveAttribute('aria-invalid', 'true');
      await expect(box(page)).toHaveAccessibleDescription(/Tick the box to continue\./);
      expect(await ordersOf(id)).toEqual([]);
      await expectNoAxeViolations(page);

      await page.keyboard.press('Space');
      await expect(box(page)).toBeChecked();
      await expect(box(page)).not.toHaveAttribute('aria-invalid', 'true');
      await goOn(page).click();
      await onPaymentPage(page);
      expect(await ordersOf(id)).toMatchObject([
        { status: 'created', price: '2999', withdrawal: { version: '0.1.0-draft' } },
      ]);
      expect((await ordersOf(id))[0]?.consent).toBeInstanceOf(Date);

      // Back without having paid, they are not asked again where they live, but for the box.
      await button(page, 'Back').click();
      await expect(heading(page)).toHaveText('Check your order');
      await expect(notice(page)).toHaveCount(0);
      await expect(lives(page, EU_UK)).toBeChecked();
      await expect(box(page)).not.toBeChecked();
    });
    await context.close();
  });

  test('a card that is refused, and time that runs out, are said on the way back', async ({
    browser,
  }) => {
    const { id, context, page } = await newBuyer(browser);
    await whileOnSale('horror', async () => {
      await openUntil(page, () => page.goto('/checkout/horror'), SUMMARY);
      await lives(page, ELSEWHERE).check();
      await press(goOn(page));
      await onPaymentPage(page);
      await button(page, 'Pay with a card that is declined').click();
      await button(page, 'Back').click();
      await expect(notice(page)).toHaveText(
        'Your payment didn’t go through. Nothing was charged. Try another card.',
      );
      await expect(notice(page)).toBeFocused();
      await expect(lives(page, ELSEWHERE)).toBeChecked();
      await expectNoAxeViolations(page);

      // "Start again" is the same button: signed in, with everything they said.
      await withAdmin(
        (sql) => sql`UPDATE orders SET status = 'expired' WHERE buyer_user_id = ${id}`,
      );
      await page.reload();
      await expect(notice(page)).toHaveText(
        'Checkout timed out. Nothing was charged. Start again.',
      );
      await press(goOn(page));
      await onPaymentPage(page);
      expect((await ordersOf(id)).map(({ status }) => status)).toEqual(['expired', 'created']);
    });
    await context.close();
  });

  test('"Remove code" changes the price, and one from another tab is seen before anybody pays', async ({
    browser,
  }) => {
    const { id, context, page } = await newBuyer(browser);
    await whileOnSale('horror', async () => {
      await openUntil(page, () => page.goto('/games/horror?code=MAYA'), '[data-buy="open"]');
      await page.goto('/checkout/horror');
      await expect(order(page).locator('[data-price]')).toHaveText('$26.99');
      await lives(page, ELSEWHERE).check();

      const other = await context.newPage();
      await other.goto('/checkout/horror');
      await button(other, 'Remove code').click();
      await expect(order(other).locator('[data-price]')).toHaveText('$29.99');
      await expect(order(other)).not.toContainText('MAYA');

      await press(goOn(page));
      await expect(notice(page)).toContainText(
        'Your order has changed since you opened this page.',
      );
      await expect(order(page).locator('[data-price]')).toHaveText('$29.99');
      expect(await ordersOf(id)).toEqual([]);
      await press(goOn(page));
      await onPaymentPage(page);
      expect(await ordersOf(id)).toMatchObject([{ price: '2999' }]);
    });
    await context.close();
  });

  test('works without JavaScript', async ({ browser }) => {
    const { id, context, page } = await newBuyer(browser, { javaScriptEnabled: false });
    await whileOnSale('horror', async () => {
      await openUntil(page, () => page.goto('/checkout/horror'), SUMMARY);
      await goOn(page).click();
      await expect(page.locator(SUMMARY)).toContainText('Choose one to continue.');
      await expect(box(page)).toBeHidden();
      await lives(page, EU_UK).check();
      await expect(box(page)).toBeVisible();
      await goOn(page).click();
      await expect(box(page)).toHaveAttribute('aria-invalid', 'true');
      await box(page).check();
      await goOn(page).click();
      // The page in between moves on by itself.
      await onPaymentPage(page);
      expect(await ordersOf(id)).toMatchObject([{ status: 'created', attempt: 1 }]);
    });
    await context.close();
  });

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

test.describe('back from the payment page (design 7.2 Order status)', () => {
  const step = (page: Page) => page.locator('[data-checkout-step]');

  test(
    'a buyer pays, and the game is theirs to download',
    { tag: CHANGES_GAMES },
    async ({ browser }) => {
      const { id, email, context, page } = await newBuyer(browser);
      await whileOnSale('horror', () =>
        withBuilds('horror', async () => {
          await openUntil(page, () => page.goto('/games/horror?code=MAYA'), '[data-buy="open"]');
          await page.goto('/checkout/horror');
          await lives(page, EU_UK).check();
          await box(page).check();
          await press(goOn(page));
          await onPaymentPage(page);
          await button(page, 'Pay').click();
          await page.waitForURL('**/checkout/horror/thank-you');
          await expect(heading(page)).toHaveText('It’s yours.');
          await expect(step(page)).toContainText(
            `Horror game is in your library. Your receipt goes to ${email}.`,
          );
          await expect(button(page, 'Download for Windows')).toBeVisible();
          await expect(step(page)).toContainText(
            'Your right to withdraw ends when the download starts.',
          );
          await expect(page.getByRole('link', { name: 'the activation page' })).toHaveAttribute(
            'href',
            '/activate',
          );
          await expectNoAxeViolations(page);
          expect(await ordersOf(id)).toMatchObject([{ status: 'paid', price: '2699' }]);
          // What they are sold from now on is nothing (AT-27).
          await page.goto('/checkout/horror');
          await expect(heading(page)).toHaveText('You already have Horror game');
          await page.goto('/library');
          await expect(page.locator('[data-library-item="horror"]')).toHaveAttribute(
            'data-state',
            'ready',
          );
        }),
      );
      await context.close();
    },
  );

  test('the page waits for the money, says so when it takes long, and changes by itself', async ({
    browser,
  }) => {
    const { id, context, page } = await newBuyer(browser, { viewport: PHONE });
    const { orderId } = await withAdmin((sql) =>
      seedOrder(sql, { status: 'created', buyer: { userId: id } }),
    );
    // Until its event comes, nobody knows of the payment: it has no page we could ask Stripe about.
    await withAdmin(
      (sql) => sql`UPDATE orders SET stripe_checkout_session_id = NULL WHERE id = ${orderId}`,
    );
    await page.clock.install();
    await page.goto('/checkout/horror/thank-you');
    await expect(heading(page)).toHaveText('Confirming your payment…');
    await expect(step(page)).toContainText('You don’t need to pay again.');
    await expectNoAxeViolations(page);
    const asked = page.waitForRequest('**/checkout/horror/status');
    await page.clock.fastForward(61_000);
    await asked;
    await expect(heading(page)).toHaveText('Still confirming.');
    await expect(step(page)).toContainText(
      'We’ll email you the moment it’s done. Nothing else to do.',
    );
    await expectNoAxeViolations(page);

    await withAdmin((sql) => sql`UPDATE orders SET status = 'expired' WHERE id = ${orderId}`);
    await page.clock.fastForward(16_000);
    await expect(heading(page)).toHaveText('Checkout timed out.');
    await expect(step(page)).toContainText('Nothing was charged.');
    await expect(page.getByRole('link', { name: 'Start again' })).toHaveAttribute(
      'href',
      '/checkout/horror',
    );
    await expectNoAxeViolations(page);
    await context.close();
  });

  test('somebody who paid on another device signs in to see their order', async ({ browser }) => {
    const email = `phone.${randomInt(1e9)}@example.com`;
    await withAdmin((sql) => seedOrder(sql, { buyer: { email } }));
    const context = await browser.newContext({ viewport: PHONE });
    await onOwnNetwork(context);
    const page = await context.newPage();
    await page.goto('/checkout/horror/thank-you');
    await expect(heading(page)).toHaveText('Sign in to see your order');
    await askForCode(page, email);
    await page.keyboard.type(await codeFor(email));
    await expect(heading(page)).toHaveText('It’s yours.');
    // No build is published in most checks.
    await expect(step(page)).toContainText('There’s nothing to download yet.');
    await context.close();
  });
});
