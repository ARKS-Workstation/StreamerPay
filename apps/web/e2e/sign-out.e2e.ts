import { expect, test, type Page } from '@playwright/test';
import { SESSION_COOKIE_NAME } from '@sp/domain';

import { expectNoAxeViolations } from './support/axe';
import { dashboardOf, newCreator } from './support/creator';
import { googlePerson, signInWithGoogle, signInWithTwitch, twitchPerson } from './support/sign-up';

/**
 * Signing out (plan 3.4 Auth, 9.4; Cookie Notice 10.3): in Settings for this browser or for every
 * one, without JavaScript too; in the phone's menu; and under a sign-up step, for someone who
 * signed in with the wrong account.
 */

const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1440, height: 1000 };
const SETTINGS = '/dashboard/settings';

const onPath = (path: string) => (url: URL) => url.pathname === path;
const button = (page: Page, name: string) =>
  page.locator('main').getByRole('button', { name, exact: true });

async function expectSignedOut(page: Page): Promise<void> {
  const cookies = await page.context().cookies();
  expect(cookies.map((cookie) => cookie.name)).not.toContain(SESSION_COOKIE_NAME);
  await page.goto('/dashboard');
  await page.waitForURL(onPath('/join'));
}

test('Settings signs out of this browser, or of every one', async ({ browser }) => {
  const creator = await newCreator();
  const here = await dashboardOf(browser, creator, { viewport: DESKTOP });
  const elsewhere = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await here.goto(SETTINGS);
  await button(here, 'Sign out').click();
  await here.waitForURL(onPath('/'));
  await expectSignedOut(here);
  // The other browser stays signed in, until it asks for both.
  const third = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await elsewhere.goto(SETTINGS);
  await button(elsewhere, 'Sign out everywhere').click();
  await elsewhere.waitForURL(onPath('/'));
  await expectSignedOut(elsewhere);
  await third.goto('/dashboard');
  await third.waitForURL(onPath('/join'));
  await Promise.all([here, elsewhere, third].map((page) => page.context().close()));
});

test('signs out without JavaScript', async ({ browser }) => {
  const page = await dashboardOf(browser, await newCreator(), { javaScriptEnabled: false });
  await page.goto(SETTINGS);
  await button(page, 'Sign out').click();
  await page.waitForURL(onPath('/'));
  await expectSignedOut(page);
  await page.context().close();
});

test('the phone’s menu has it too, by keyboard', async ({ browser }) => {
  const page = await dashboardOf(browser, await newCreator(), { viewport: PHONE });
  await page.goto('/dashboard');
  await page.getByRole('button', { name: 'Menu' }).focus();
  await page.keyboard.press('Enter');
  const out = page
    .getByRole('navigation', { name: 'Menu' })
    .getByRole('button', { name: 'Sign out' });
  await expect(out).toBeVisible();
  // A finger's width, like the links above it (design 5.2).
  expect((await out.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await expectNoAxeViolations(page);
  for (let i = 0; i < 4; i += 1) await page.keyboard.press('Tab');
  await expect(out).toBeFocused();
  await page.keyboard.press('Enter');
  await page.waitForURL(onPath('/'));
  await expectSignedOut(page);
  await page.context().close();
});

test('a sign-up with the wrong account starts over with another', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await signInWithGoogle(page, googlePerson());
  await page.waitForURL(onPath('/join/channel'));
  await expect(page.getByText('Wrong account?')).toBeVisible();
  await button(page, 'Sign out').click();
  await page.waitForURL(onPath('/join'));

  await signInWithTwitch(page, twitchPerson());
  await page.waitForURL(onPath('/join/terms'));
  await expect(page.getByText('Wrong account?')).toBeVisible();
  await button(page, 'Sign out').click();
  await page.waitForURL(onPath('/join'));
  const mine = twitchPerson();
  await signInWithTwitch(page, mine);
  await page.waitForURL(onPath('/join/terms'));
  await expect(page.locator('main [data-code-chip]')).toHaveAttribute(
    'data-code-chip',
    mine.login.toUpperCase(),
  );
});
