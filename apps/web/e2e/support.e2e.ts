import { expect, test, type Page, type Route } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { signedIn } from './support/db';
import { askForCode, codeFor, emailField, onOwnNetwork, signInForm } from './support/email-code';
import { press } from './support/press';
import { supportBuyer } from './support/support';

/**
 * Writing to support (M2.28, plan 14.1, design 7.3 Contact support), as far as the form goes. What
 * it sends is read by a founder in `console-queue.e2e.ts`: only that file opens items in the queue,
 * so nothing here is really sent.
 */

const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1440, height: 1000 };
const SEND = '**/help/contact/send';

const title = (page: Page) => page.getByRole('heading', { level: 1 });
const topic = (page: Page) => page.getByLabel('What is it about?');
const game = (page: Page) => page.getByLabel('Which game?');
const words = (page: Page) => page.getByRole('textbox');
const box = (page: Page) => page.getByLabel('Attach crash logs and system details');
const send = (page: Page) => page.getByRole('button', { name: 'Send' });

let people = 0;
/** A buyer of their own for each check, on the page of the form. */
const open = async (
  browser: Parameters<typeof signedIn>[0],
  path = '/help/contact',
  viewport = DESKTOP,
) => {
  people += 1;
  const buyer = await supportBuyer(`writes.${process.pid}.${people}@example.test`);
  const context = await signedIn(browser, buyer.userId, 'email_code', { viewport });
  const page = await context.newPage();
  await page.goto(path);
  return { page, buyer };
};
/** What the form sent. */
const sentBy = (route: Route) => route.request().postDataJSON() as Record<string, unknown>;

test('every help page leads to it, and it asks who you are first', async ({ page }) => {
  await onOwnNetwork(page.context());
  await page.setViewportSize(DESKTOP);
  await page.goto('/help/game-doesnt-work');
  await page.getByRole('main').getByRole('link', { name: 'Write to us' }).first().click();
  await page.waitForURL((url) => url.pathname === '/help/contact/not-working');
  await expect(title(page)).toHaveText('Contact support');
  await expect(page.getByRole('button', { name: 'Sign in with Twitch' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Write to us by email' })).toHaveAttribute(
    'href',
    '/contact',
  );
  await expectNoAxeViolations(page);

  // Signed in, they are back with the topic they came for.
  const email = `asks.${process.pid}.${Date.now()}@example.test`;
  await supportBuyer(email);
  await emailField(page).waitFor();
  await expect(signInForm(page)).toHaveAttribute('data-sign-in', 'email');
  await askForCode(page, email);
  await page.keyboard.type(await codeFor(email));
  await expect(topic(page)).toHaveValue('not_working');
  await expect(page).toHaveURL(/\/help\/contact\/not-working$/);
  await expect(page.locator('main')).not.toContainText('That didn’t go through');
  // Their only game is picked, and the box is ticked.
  await expect(game(page).locator('option:checked')).toHaveText(
    /^Horror game, bought Sep 2, 2025 for \$29\.99$/,
  );
  await expect(box(page)).toBeChecked();
});

test('sends what was typed once, by keyboard, on a phone', async ({ browser }) => {
  const { page, buyer } = await open(browser, '/help/contact', PHONE);
  const seen: Record<string, unknown>[] = [];
  let drop = true;
  await page.route(SEND, async (route) => {
    seen.push(sentBy(route));
    if (drop) {
      drop = false;
      await route.abort();
      return;
    }
    await route.fulfill({ json: { reference: 'K7Q2MD' } });
  });
  await expect(topic(page)).toHaveValue('');
  // Nothing typed: the first field that needs something says so and takes the keyboard.
  await press(send(page));
  await expect(topic(page)).toBeFocused();
  await expect(page.getByText('Pick what it’s about.')).toBeVisible();
  await expect(page.getByText('Write your message first.')).toBeVisible();
  await expectNoAxeViolations(page);
  expect(seen).toEqual([]);

  // The box follows the topic, until they press it themselves.
  await topic(page).selectOption({ label: 'Refunds' });
  await expect(box(page)).not.toBeChecked();
  await expect(page.getByRole('link', { name: 'Here’s how to ask for it' })).toBeVisible();
  await topic(page).selectOption({ label: 'The game doesn’t work' });
  await expect(box(page)).toBeChecked();
  await expect(page.getByText(/the name and system of 2 computers/)).toBeVisible();
  await box(page).focus();
  await page.keyboard.press('Space');
  await topic(page).selectOption({ label: 'Activation and devices' });
  await topic(page).selectOption({ label: 'The game doesn’t work' });
  await expect(box(page)).not.toBeChecked();
  await words(page).fill('It stops at the menu.\n<b>Always</b>');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);

  // The connection drops: what they wrote stays, and pressing again sends the same message.
  await send(page).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('main [role="alert"]')).toHaveText(
    'We couldn’t reach StreamerPay. Try again.',
  );
  await expect(words(page)).toHaveValue('It stops at the menu.\n<b>Always</b>');
  await page.keyboard.press('Enter');
  await expect(title(page)).toHaveText('Sent. We’ll reply by email.');
  await expect(title(page)).toBeFocused();
  await expect(page.getByRole('main')).toContainText('within 7 days, to w•••@example.test');
  await expect(page.getByRole('main')).toContainText('#K7Q2MD');
  await expectNoAxeViolations(page);
  const [first, second] = seen;
  expect(first).toMatchObject({
    ...{ topic: 'not_working', about: buyer.orderId, details: false },
    text: 'It stops at the menu.\n<b>Always</b>',
  });
  expect(second).toEqual(first);
  expect(seen).toHaveLength(2);
  await page.context().close();
});

test('nothing goes along without a game, and a refusal keeps what was typed', async ({
  browser,
}) => {
  const { page } = await open(browser, '/help/contact/not-working');
  const seen: Record<string, unknown>[] = [];
  await page.route(SEND, async (route) => {
    seen.push(sentBy(route));
    await route.fulfill({
      status: 401,
      json: { error: { code: 'signed_out', message: 'You’re signed out.' } },
    });
  });
  await words(page).fill('Hello');
  await game(page).selectOption('');
  await expect(box(page)).toHaveCount(0);
  await press(send(page));
  const alert = page.locator('main [role="alert"]');
  await expect(alert).toContainText('You’re signed out. Your message is still here');
  await expect(alert.getByRole('link', { name: 'sign in in a new tab' })).toHaveAttribute(
    'target',
    '_blank',
  );
  await expect(words(page)).toHaveValue('Hello');
  expect(seen).toMatchObject([{ about: null, details: false }]);
  await page.context().close();
});

test('works without a script, and says when it has to be written again', async ({ browser }) => {
  people += 1;
  const buyer = await supportBuyer(`writes.${process.pid}.${people}@example.test`);
  const context = await signedIn(browser, buyer.userId, 'email_code', { javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto('/help/contact/refunds');
  await expect(topic(page)).toHaveValue('refunds');
  await expect(page.locator('main')).not.toContainText('That didn’t go through');
  // Nothing written: it comes back with the topic, and says so.
  await send(page).click();
  await expect(page).toHaveURL(/\/help\/contact\/refunds\?again=1$/);
  await expect(page.locator('main')).toContainText('That didn’t go through. Please write');
  await expect(topic(page)).toHaveValue('refunds');
  await context.close();
});

test('an address that names no topic is a 404', async ({ page }) => {
  for (const path of ['/help/contact/refund', '/help/contact/refunds/more']) {
    expect((await page.goto(path))?.status(), path).toBe(404);
  }
});
