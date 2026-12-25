import { readFile } from 'node:fs/promises';

import { expect, test, type Browser, type Page } from '@playwright/test';
import { SESSION_COOKIE_NAME } from '@sp/domain';

import { expectNoAxeViolations } from './support/axe';
import { dashboardOf, newCreator, type E2eCreator } from './support/creator';
import { withAdmin } from './support/db';
import { giveCopy } from './support/game';
import { signInWithTwitch, twitchPerson } from './support/sign-up';

/**
 * A streamer's own data in Settings (plan 9.4, design 7.3): the export, and the danger zone, where
 * they delete their account or, with a game of their own, close its creator side alone. Whoever did
 * can come back to it (Creator Terms 30.7).
 */

const DESKTOP = { width: 1440, height: 1000 };
const SETTINGS = '/dashboard/settings';
const CLOSE = '**/dashboard/settings/close';

const onPath = (path: string) => (url: URL) => url.pathname === path;
const settingsOf = async (browser: Browser, creator: E2eCreator): Promise<Page> => {
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await page.goto(SETTINGS);
  return page;
};
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const toast = (page: Page) => page.locator('.sp-toast[data-state="open"]');
const signedIn = async (page: Page) =>
  (await page.context().cookies()).some(({ name }) => name === SESSION_COOKIE_NAME);
/** What is left of them: their creator status, by whoever has it now, and their own account. */
const left = ({ creatorId, userId }: E2eCreator) =>
  withAdmin(async (sql) => {
    const [row] = await sql<{ status: string; email: string | null; gone: boolean }[]>`
      SELECT c.status, u.email, u.deleted_at IS NOT NULL AS gone
      FROM creators c, users u WHERE c.id = ${creatorId} AND u.id = ${userId}
    `;
    return row && { ...row };
  });

test('exports their data as a JSON file', async ({ browser }) => {
  const creator = await newCreator();
  const page = await settingsOf(browser, creator);
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Export my data' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^streamerpay-data-\d{4}-\d\d-\d\d\.json$/);
  const data = JSON.parse(await readFile(await file.path(), 'utf8')) as {
    profile: object;
    codes: object[];
    channels: object[];
  };
  expect(data.profile).toMatchObject({ email: creator.email, pageName: creator.handle });
  expect(data.codes).toMatchObject([{ code: creator.code, current: true }]);
  expect(data.channels).toMatchObject([{ platform: 'twitch', name: creator.handle }]);
  expect(page.url()).toContain(SETTINGS);
  await page.context().close();
});

test('deletes the account by keyboard, once it has said what that does', async ({ browser }) => {
  const creator = await newCreator();
  const elsewhere = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await elsewhere.goto(`/c/${creator.handle}`);
  await expect(elsewhere.getByRole('heading', { level: 1 })).toContainText(creator.handle);
  const page = await settingsOf(browser, creator);
  const zone = page.getByRole('region', { name: 'Delete your account' });
  const trigger = zone.getByRole('button', { name: 'Delete account' });
  await expect(zone.getByRole('button')).toHaveCount(1);
  await trigger.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Delete your account?' });
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await expect(dialog).toContainText(`Code ${creator.code} stops working for new orders.`);
  await expect(dialog).toContainText('Sales so far still clear and get paid.');
  await expect(dialog).toContainText('We keep your sales and payout records');
  await expect(dialog).toContainText('your code and page name in case you come back.');
  // Only ever as a condition: whether there is any can be about the sales of somebody they invited.
  await expect(dialog).toContainText('If there’s money to settle, we keep your email address');
  await expect(dialog).not.toContainText('Your games');
  await expectNoAxeViolations(page);
  // Enter where the focus starts deletes nothing.
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  expect(await left(creator)).toEqual({ status: 'active', email: creator.email, gone: false });

  await page.keyboard.press('Enter');
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: 'Delete account' })).toBeFocused();
  await page.keyboard.press('Enter');
  await page.waitForURL(onPath('/goodbye'));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Your account is deleted');
  await expectNoAxeViolations(page);
  expect(await signedIn(page)).toBe(false);
  expect(await left(creator)).toEqual({ status: 'closed', email: null, gone: true });

  // There is no way back to Settings, in this browser or another, and their page is gone.
  await page.goBack();
  await expect(page).not.toHaveURL(new RegExp(SETTINGS));
  await elsewhere.goto('/dashboard');
  await elsewhere.waitForURL(onPath('/join'));
  const response = await elsewhere.goto(`/c/${creator.handle}`);
  expect(response?.status()).toBe(404);
  await Promise.all([page, elsewhere].map((one) => one.context().close()));
});

test('who deleted their account can come back to it, with their code and page', async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP);
  const who = twitchPerson();
  const signIn = async () => {
    await signInWithTwitch(page, who);
    await page.waitForURL(onPath('/join/terms'));
    await expect(page.locator('main [data-code-chip]')).toHaveAttribute(
      'data-code-chip',
      who.login.toUpperCase(),
    );
  };
  const agree = async () => {
    await button(page, 'I agree').click();
    await page.waitForURL(onPath('/dashboard'));
  };
  const theirPage = async () => (await page.request.get(`/c/${who.login}`)).status();
  await signIn();
  await agree();
  expect(await theirPage()).toBe(200);

  await page.goto(SETTINGS);
  await button(page, 'Delete account').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete account' }).click();
  await page.waitForURL(onPath('/goodbye'));
  await expect(
    page.getByText('Sign in again with the same Twitch or Google account'),
  ).toBeVisible();
  expect(await theirPage()).toBe(404);

  // Theirs again as before, and at work once they have agreed again.
  await signIn();
  expect(await theirPage()).toBe(404);
  await agree();
  expect(await theirPage()).toBe(200);
});

test('with a game of their own they can close the creator side alone', async ({ browser }) => {
  const creator = await newCreator();
  await giveCopy(creator.userId, { kind: 'review' });
  const page = await settingsOf(browser, creator);
  const zone = page.getByRole('region', { name: 'Close your account' });
  await zone.getByRole('button', { name: 'Delete account' }).click();
  const all = page.getByRole('dialog', { name: 'Delete your account?' });
  await expect(all).toContainText('Your games go too, and we can’t give them back.');
  await page.keyboard.press('Escape');
  await expect(all).toHaveCount(0);

  await zone.getByRole('button', { name: 'Close creator account' }).click();
  const dialog = page.getByRole('dialog', { name: 'Close your creator account?' });
  await expect(dialog).toContainText('You keep your games.');
  await expectNoAxeViolations(page);
  await dialog.getByRole('button', { name: 'Close creator account' }).click();
  await page.waitForURL(onPath('/goodbye'));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Your creator account is closed',
  );
  await expect(page.getByText('You keep your games.')).toBeVisible();
  expect(await signedIn(page)).toBe(false);
  expect(await left(creator)).toEqual({ status: 'closed', email: creator.email, gone: false });
  await page.context().close();
});

test('a founder can close only the creator side', async ({ browser }) => {
  const creator = await newCreator();
  const { userId } = creator;
  await withAdmin((sql) => sql`INSERT INTO founders (user_id) VALUES (${userId})`);
  try {
    const page = await settingsOf(browser, creator);
    const zone = page.getByRole('region', { name: 'Close your account' });
    await expect(zone.getByRole('button')).toHaveText(['Close creator account']);
    await expect(zone).toContainText('the console opens with it');
    await page.context().close();
  } finally {
    await withAdmin((sql) => sql`DELETE FROM founders WHERE user_id = ${userId}`);
  }
});

test('says so when it was not deleted, or when nobody can tell', async ({ browser }) => {
  const creator = await newCreator();
  const page = await settingsOf(browser, creator);
  const confirm = async () => {
    await button(page, 'Delete account').click();
    await page.getByRole('dialog').getByRole('button', { name: 'Delete account' }).click();
  };
  await page.route(CLOSE, (route) =>
    route.fulfill({ status: 500, json: { error: { code: 'internal', message: 'It broke.' } } }),
  );
  await confirm();
  await expect(toast(page)).toContainText('We didn’t delete your account.');
  await expect(toast(page)).toContainText('It broke.');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await toast(page).getByRole('button').click();
  await expect(toast(page)).toHaveCount(0);
  await page.unroute(CLOSE);
  await page.route(CLOSE, (route) => route.abort());
  await confirm();
  await expect(toast(page)).toContainText('Reload the page to see whether it went through.');
  expect(await left(creator)).toMatchObject({ status: 'active' });
  await page.unroute(CLOSE);

  // A link to the last page fools nobody who is signed in.
  await page.goto('/goodbye');
  await page.waitForURL(onPath('/'));
  await page.context().close();
});
