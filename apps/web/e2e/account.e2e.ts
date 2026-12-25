import { readFile } from 'node:fs/promises';

import { expect, test, type Browser, type Page } from '@playwright/test';
import type { BuyerExport } from '@sp/db';
import { SESSION_COOKIE_NAME } from '@sp/domain';

import { expectNoAxeViolations } from './support/axe';
import { dashboardOf, newCreator } from './support/creator';
import { signedIn, withAdmin } from './support/db';
import { askForCode, codeFor, onOwnNetwork } from './support/email-code';
import { founderTest } from './support/fixtures';
import { press, taken } from './support/press';
import { supportBuyer, type SupportBuyer } from './support/support';

/**
 * The page of a buyer's account (plan 14.1, design 7.3): signing in to it, their data as a file, how
 * the site looks for them, and deleting the account once they have read what they lose.
 */

const DESKTOP = { width: 1440, height: 1000 };

const onPath = (path: string) => (url: URL) => url.pathname === path;
let n = 0;
/** Somebody who bought the horror game. */
const newBuyer = () => supportBuyer(`account.${process.pid}.${(n += 1)}@example.test`);
const accountOf = async (browser: Browser, { userId }: Pick<SupportBuyer, 'userId'>) => {
  const context = await signedIn(browser, userId, 'email_code', { viewport: DESKTOP });
  const page = await context.newPage();
  await page.goto('/account');
  return page;
};
const zone = (page: Page) => page.getByRole('region', { name: 'Delete your account' });
const question = (page: Page) => page.getByRole('dialog', { name: 'Delete your account?' });
const toast = (page: Page) => page.locator('.sp-toast[data-state="open"]');
const gone = (userId: string) =>
  withAdmin(async (sql) => {
    const [row] = await sql<{ gone: boolean }[]>`
      SELECT deleted_at IS NOT NULL AS gone FROM users WHERE id = ${userId}
    `;
    return row?.gone;
  });

test('asks for the code from an email first, and comes back to the account', async ({ page }) => {
  await onOwnNetwork(page.context());
  await page.goto('/account');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Your account');
  await expectNoAxeViolations(page);
  const email = `account.new.${process.pid}@example.test`;
  await askForCode(page, email);
  await page.keyboard.type(await codeFor(email));
  await expect(page.getByText(`You sign in with ${email}`)).toBeVisible();
  await expect(page).toHaveURL(onPath('/account'));
  await expectNoAxeViolations(page);
  // Nobody needs a bot check any more, and the footer leads here from every page.
  await page.goto('/help');
  await expect(page.locator('[data-theme-select]')).toHaveCount(0);
  await page.getByRole('contentinfo').getByRole('link', { name: 'Your account' }).click();
  await expect(page).toHaveURL(onPath('/account'));
});

test('gives them their data as a file', async ({ browser }) => {
  const buyer = await newBuyer();
  const page = await accountOf(browser, buyer);
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Export my data' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^streamerpay-data-\d{4}-\d\d-\d\d\.json$/);
  const data = JSON.parse(await readFile(await file.path(), 'utf8')) as BuyerExport;
  expect(data.orders).toMatchObject([{ id: buyer.orderId, game: 'Horror game' }]);
  expect(data.games).toMatchObject([{ game: 'Horror game', kind: 'purchase' }]);
  await page.context().close();
});

test('keeps how the site looks for them', async ({ browser }) => {
  const page = await accountOf(browser, await newBuyer());
  const light = page.getByRole('group', { name: 'Theme' }).getByRole('radio', { name: 'Light' });
  await taken(light);
  await light.check({ force: true });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  // While the page cross-fades to its new colours, a press lands on the fade.
  await page.waitForFunction(() => !document.activeViewTransition);
  const reduce = page.getByRole('group', { name: 'Motion' }).getByRole('radio', { name: 'Reduce' });
  await reduce.check({ force: true });
  await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduce');
  await expect
    .poll(
      async () =>
        (await page.context().cookies()).filter(({ name }) => /^sp_(theme|motion)$/.test(name))
          .length,
    )
    .toBe(2);
  await page.reload();
  await expect(light).toBeChecked();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(toast(page)).toHaveCount(0);
  await page.context().close();
});

test('deletes the account by keyboard, once it has said what they lose', async ({ browser }) => {
  const buyer = await newBuyer();
  const elsewhere = await accountOf(browser, buyer);
  const page = await accountOf(browser, buyer);
  const trigger = zone(page).getByRole('button', { name: 'Delete account' });
  await trigger.focus();
  await page.keyboard.press('Enter');
  const cancel = question(page).getByRole('button', { name: 'Cancel' });
  await expect(cancel).toBeFocused();
  await expect(question(page)).toContainText('You lose Horror game, and we can’t give it back.');
  await expect(question(page)).toContainText(
    'We keep your orders and receipts, as the law requires.',
  );
  await expectNoAxeViolations(page);
  // Enter where the focus starts deletes nothing.
  await page.keyboard.press('Enter');
  await expect(question(page)).toHaveCount(0);
  await expect(trigger).toBeFocused();
  expect(await gone(buyer.userId)).toBe(false);

  await page.keyboard.press('Enter');
  await expect(cancel).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await page.waitForURL(onPath('/goodbye'));
  await expect(page.locator('[data-goodbye="buyer"]')).toContainText('Your account is deleted');
  await expectNoAxeViolations(page);
  const cookies = await page.context().cookies();
  expect(cookies.some(({ name }) => name === SESSION_COOKIE_NAME)).toBe(false);
  expect(await gone(buyer.userId)).toBe(true);

  // Every other browser of theirs is signed out as well.
  await elsewhere.goto('/account');
  await expect(elsewhere.locator('[data-account="sign-in"]')).toBeVisible();
  await Promise.all([page, elsewhere].map((one) => one.context().close()));
});

test('says so when it did not work, and when nobody knows', async ({ browser }) => {
  const buyer = await newBuyer();
  const page = await accountOf(browser, buyer);
  const tryIt = async () => {
    await press(zone(page).getByRole('button', { name: 'Delete account' }));
    await question(page).getByRole('button', { name: 'Delete account' }).click();
  };
  await page.route('**/account/delete', (route) => route.abort());
  await tryIt();
  await expect(toast(page)).toContainText('Reload the page to see whether it went through.');
  await page.unroute('**/account/delete');
  await withAdmin((sql) => sql`DELETE FROM sessions WHERE user_id = ${buyer.userId}`);
  await tryIt();
  await expect(toast(page).last()).toContainText('You’re signed out. Sign in again.');
  expect(await gone(buyer.userId)).toBe(false);
  await page.context().close();
});

test('leads a streamer to their dashboard, where their code and money are', async ({ browser }) => {
  const page = await dashboardOf(browser, await newCreator(), { viewport: DESKTOP });
  await page.goto('/account');
  await expect(zone(page).getByRole('button')).toHaveCount(0);
  await zone(page).getByRole('link', { name: 'Open your settings' }).click();
  await expect(page).toHaveURL(/\/dashboard\/settings#close-account$/);
  await page.context().close();
});

test('the code of an email opens a streamer’s games and account, and not their dashboard', async ({
  browser,
}) => {
  const { userId } = await newCreator();
  const context = await signedIn(browser, userId, 'email_code', { viewport: DESKTOP });
  const page = await context.newPage();
  for (const path of ['/dashboard', '/dashboard/settings']) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/join\?signin=by_code$/);
  }
  await expect(page.getByRole('main')).toContainText(
    'The code from our email opens your games, but not your dashboard.',
  );
  await expect(page.getByRole('main').getByText('Sign in with Twitch')).toBeVisible();
  await expectNoAxeViolations(page);
  // Nor does the link to their data give it (`streamer-sign-in.test.ts` tries every address).
  const file = await page.request.get('/dashboard/settings/export', { maxRedirects: 0 });
  expect([file.status(), file.headers().location]).toEqual([303, '/join?signin=by_code']);
  await page.goto('/library');
  await expect(page).toHaveURL(onPath('/library'));
  await page.goto('/account');
  await expect(zone(page).getByRole('button')).toHaveCount(0);
  await expect(zone(page).getByRole('link', { name: 'Open your settings' })).toBeVisible();
  await context.close();
});

founderTest('a founder deletes the account of a buyer who asked for it', async ({ page }) => {
  const buyer = await newBuyer();
  await page.goto(`/console/messages/people/${buyer.userId}`);
  await press(page.getByRole('button', { name: 'Delete account' }));
  const dialog = page.getByRole('dialog', { name: 'Delete this account?' });
  const why = dialog.getByLabel('Why');
  const submit = dialog.getByRole('button', { name: 'Delete account' });
  await submit.click();
  await expect(dialog).toContainText('Pick one.');
  await expect(why).toBeFocused();
  await expectNoAxeViolations(page);

  // They paid for the game, so no misuse takes it from them (Buyer Terms 18.9).
  await why.selectOption({ label: 'Misuse that nothing else could stop' });
  await dialog.getByLabel('Reason').fill('Sells copies');
  await submit.click();
  await expect(dialog).toContainText('They would lose Horror game, which they paid for.', {
    timeout: 30_000,
  });
  expect(await gone(buyer.userId)).toBe(false);

  await why.selectOption({ label: 'They asked us to' });
  await submit.click();
  await page.waitForURL(onPath('/console/messages'));
  await expect(toast(page)).toContainText('The account is deleted.');
  expect(await gone(buyer.userId)).toBe(true);
});
