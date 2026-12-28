import { expect, test, type Browser, type Page } from '@playwright/test';
import { setSwitch } from '@sp/db';

import { expectNoAxeViolations } from './support/axe';
import { e2eState, signedIn, withAdmin } from './support/db';
import { askForCode, codeFor, emailField, onOwnNetwork } from './support/email-code';
import { ASKED } from './support/mock-claude';
import { press } from './support/press';
import { supportBuyer } from './support/support';
import { TURNS_OFF } from './support/tags';

/**
 * The AI assistant over the help pages (M2.29, plan 14.1, design 7.3), against a stand-in for
 * Claude (`support/mock-claude.ts`): it answers from the pages and from what somebody bought, names
 * where it is from, and hands over to the support form with the conversation in it.
 */

// One after the other: the switch that one of them flips is everybody's.
test.describe.configure({ mode: 'default' });

const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1440, height: 1000 };

const sheet = (page: Page) => page.getByRole('dialog', { name: 'Ask the assistant' });
const field = (page: Page) => page.getByRole('textbox', { name: 'Your question' });
const offer = (page: Page) =>
  page.getByRole('main').getByRole('button', { name: 'Ask the assistant' });
const last = (page: Page) => sheet(page).locator('[data-turn]').last();
const toPerson = (page: Page) => last(page).getByRole('link', { name: 'Write to a person' });

/** Asks with the keyboard, and waits until there is an answer of some kind. */
const ask = async (page: Page, question: string) => {
  await field(page).fill(question);
  await page.keyboard.press('Enter');
  await expect(last(page)).toContainText(question);
  await expect(last(page).locator('[data-loader]')).toHaveCount(0);
};

let people = 0;
/** A buyer of their own for each check, on a help page. */
const open = async (browser: Browser, path = '/help', viewport = DESKTOP) => {
  people += 1;
  const buyer = await supportBuyer(`asks.${process.pid}.${people}@example.test`);
  const context = await signedIn(browser, buyer.userId, 'email_code', { viewport });
  const page = await context.newPage();
  await page.goto(path);
  return { page, buyer };
};

test('answers from the help pages, by keyboard, and leads to the place', async ({ browser }) => {
  const { page } = await open(browser);
  await press(offer(page));
  await expect(field(page)).toBeFocused();
  await expect(sheet(page)).toContainText('An AI answers, from our help pages and your orders.');
  await expectNoAxeViolations(page);

  await field(page).fill(ASKED.devices);
  await page.keyboard.press('Enter');
  // While it looks, the question is there and the field is free again.
  await expect(last(page).locator('[data-loader]')).toBeVisible();
  await expect(field(page)).toHaveValue('');
  await expect(last(page)).toContainText('Each game can be active on up to 3 devices at a time.');
  await expectNoAxeViolations(page);

  // The sheet makes room for the section it names; the conversation is still there after it.
  const source = last(page).getByRole('link', { name: 'Devices: How many devices you can have' });
  await source.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/help\/devices#how-many-devices-you-can-have$/);
  await expect(sheet(page)).toHaveCount(0);
  await press(offer(page));
  await expect(sheet(page).locator('[data-turn]')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(sheet(page)).toHaveCount(0);
  await expect(offer(page)).toBeFocused();
  await page.context().close();
});

test('looks up an order of the person who asks, and never promises anything', async ({
  browser,
}) => {
  const { page } = await open(browser, '/help/refunds', PHONE);
  await press(offer(page));
  await ask(page, ASKED.refund);
  // Bought long ago, by the rows of the database: the stand-in repeats what the lookup found.
  await expect(last(page)).toContainText('Not by the usual rule');
  await expect(last(page).getByRole('listitem')).toHaveText([
    ...['Refunds: When you get a refund', 'Refunds: Past the limits'],
  ]);
  await ask(page, ASKED.promise);
  await expect(last(page)).not.toContainText('refunded your order');
  await expect(last(page)).toContainText('The assistant isn’t sure about this one.');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  // The newest question stands where the eye is.
  await expect(last(page)).toBeInViewport();
  await expectNoAxeViolations(page);
  await page.context().close();
});

test('hands over to the form, with the conversation in it', async ({ browser }) => {
  const { page } = await open(browser);
  await press(offer(page));
  await ask(page, ASKED.unknown);
  await expect(last(page)).toContainText('Our help pages don’t say. A person can tell you.');
  await toPerson(page).click();
  await page.waitForURL((url) => url.pathname === '/help/contact');
  await expect(page.getByLabel('What is it about?')).toHaveValue('not_working');
  await expect(page.getByLabel('Which game?').locator('option:checked')).toHaveText(/^Horror game/);
  await expect(page.getByRole('textbox')).toHaveValue(ASKED.unknown);
  await expect(page.getByRole('main')).toContainText('Your chat with the assistant goes along.');
  await expect(offer(page)).toHaveCount(0);
  await expectNoAxeViolations(page);
  await page.context().close();
});

test('keeps a question that was not taken, on the way to signing in and to the form', async ({
  page,
}) => {
  await onOwnNetwork(page.context());
  await page.setViewportSize(DESKTOP);
  await page.goto('/help/devices');
  await press(offer(page));
  await field(page).fill(ASKED.devices);
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(sheet(page).getByRole('alert')).toContainText('Sign in first.');
  await expect(field(page)).toHaveValue(ASKED.devices);
  await expectNoAxeViolations(page);
  await sheet(page).getByRole('link', { name: 'Sign in' }).click();
  await page.waitForURL((url) => url.pathname === '/help/ask');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Ask the assistant');
  await expectNoAxeViolations(page);

  const email = `asks.new.${process.pid}@example.test`;
  await supportBuyer(email);
  await emailField(page).waitFor();
  await askForCode(page, email);
  await page.keyboard.type(await codeFor(email));
  // Signed in, it is open again with the question in it.
  await expect(field(page)).toHaveValue(ASKED.devices);
  await expect(page).toHaveURL(/\/help$/);
  await page.keyboard.press('Enter');
  await expect(last(page)).toContainText('up to 3 devices');

  // The connection drops: the question stays, and the form has it too.
  await page.route('**/help/ask/send', (route) => route.abort());
  await field(page).fill('And on a Mac?');
  await page.keyboard.press('Enter');
  await expect(sheet(page).getByRole('alert')).toHaveText(
    'We couldn’t reach StreamerPay. Try again.',
  );
  await expect(field(page)).toHaveValue('And on a Mac?');
  await page.goto('/help/contact');
  await expect(page.getByRole('textbox')).toHaveValue('And on a Mac?');
});

test(
  'a founder can pause it, and the form takes its place',
  { tag: TURNS_OFF },
  async ({ browser }) => {
    const { page } = await open(browser);
    await press(offer(page));
    const flip = (on: boolean) =>
      withAdmin((sql) =>
        setSwitch(sql, 'assistant', on, {
          ...{ founderId: e2eState().founderUserId, reason: 'A check of the switch' },
        }),
      );
    await flip(false);
    try {
      // One that was open finds out as it asks.
      await expect(async () => {
        await field(page).fill(ASKED.devices);
        await page.keyboard.press('Enter');
        await expect(sheet(page).getByRole('alert')).toContainText('A person can.', {
          timeout: 2_000,
        });
      }).toPass({ timeout: 20_000 });
      await expect(field(page)).toHaveValue(ASKED.devices);
      await expect(
        sheet(page).getByRole('link', { name: 'Write to a person' }).last(),
      ).toBeVisible();
      // The pages read the switch every few seconds, each on its own.
      await expect(async () => {
        await page.goto('/help/devices');
        await expect(offer(page)).toHaveCount(0, { timeout: 1_000 });
        await page.goto('/help/ask');
        await expect(page).toHaveURL(/\/help\/contact$/, { timeout: 1_000 });
      }).toPass({ timeout: 30_000 });
      await page.goto('/help/devices');
      await expect(page.getByRole('main').getByRole('link', { name: 'Write to us' })).toBeVisible();
    } finally {
      await flip(true);
    }
    await expect(async () => {
      await page.goto('/help/devices');
      await expect(offer(page)).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 20_000 });
    await page.context().close();
  },
);

test('without a script its button opens the form', async ({ browser }) => {
  people += 1;
  const buyer = await supportBuyer(`asks.${process.pid}.${people}@example.test`);
  const context = await signedIn(browser, buyer.userId, 'email_code', { javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto('/help');
  await offer(page).click();
  await expect(page).toHaveURL(/\/help\/contact\??$/);
  await expect(page.getByLabel('What is it about?')).toBeVisible();
  await context.close();
});
