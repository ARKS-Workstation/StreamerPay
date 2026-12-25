import { randomInt } from 'node:crypto';

import { expect, test, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { E2E_PORT, withAdmin } from './support/db';
import {
  googlePerson,
  newChannel,
  onYouTube,
  signInWithGoogle,
  signInWithTwitch,
  twitchPerson,
} from './support/sign-up';

/**
 * The end of a sign-up (plan 9.1 step 2, T20, T52, design 6.2, 7.3, 9.4): the new code revealed,
 * the terms in five lines, "I agree", and the dashboard with the code and each game's link. Both
 * ways in are walked in one session, as in the milestone's exit test, against the local stand-ins
 * for Twitch, Google and YouTube. A new version of the terms asks again at the next sign-in.
 */

const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1440, height: 1000 };
const GAMES = ['horror', 'cozy', 'szr'];

const heading = (page: Page) => page.getByRole('heading', { level: 1 });
const chip = (page: Page) => page.locator('main [data-code-chip]');
const agree = (page: Page) => page.getByRole('button', { name: 'I agree' });
const onPath = (path: string) => (url: URL) => url.pathname === path;

/** What agreeing left in the database for the person behind a platform account. */
const agreements = (subject: string) =>
  withAdmin(async (sql) => {
    const rows = await sql<{ document: string; version: string }[]>`
      SELECT t.document, t.version FROM terms_acceptances t
      JOIN oauth_identities i ON i.user_id = t.user_id
      WHERE i.provider_subject = ${subject} ORDER BY t.accepted_at, t.id
    `;
    return [...rows];
  });

/** The version the page says it is agreeing to. */
const versionOn = async (page: Page) =>
  (await page.locator('main form input[name="version"]').getAttribute('value')) ?? '';

/** The dashboard's Home, with this code and a link for each game that carries it. */
async function expectDashboard(page: Page, code: string): Promise<void> {
  await expect(heading(page)).toHaveText('Home');
  await expect(chip(page)).toHaveAttribute('data-code-chip', code);
  for (const game of GAMES) {
    await expect(page.locator(`[data-game-link="${game}"] [role="group"]`)).toContainText(
      `http://localhost:${E2E_PORT}/games/${game}?code=${code}`,
    );
  }
}

test('a Twitch sign-up shows the code and the terms, and ends on the dashboard', async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP);
  const who = twitchPerson();
  await signInWithTwitch(page, who);
  await page.waitForURL(onPath('/join/terms'));
  const code = who.login.toUpperCase();
  await expect(heading(page)).toHaveText('This is your code.');
  await expect(chip(page)).toHaveAttribute('data-code-chip', code);
  await expect(chip(page)).toHaveText(new RegExp(`^${code}`));

  const lines = page.getByRole('region', { name: 'The terms in five lines' }).getByRole('listitem');
  await expect(lines).toHaveCount(5);
  await expect(lines.nth(1)).toHaveText(
    'You get 30% of each sale after sales tax and card fees made with your code or links.',
  );
  await expect(page.locator('[data-draft]')).toContainText('DRAFT.');
  await expect(page.getByRole('link', { name: 'Read the full terms' })).toHaveAttribute(
    'href',
    '/terms/creator',
  );
  await expectNoAxeViolations(page);

  // Nothing is agreed to until they say so: the dashboard sends them back here.
  expect(await agreements(who.id)).toEqual([]);
  await page.goto('/dashboard');
  await page.waitForURL(onPath('/join/terms'));

  // By keyboard alone: the code's button, the terms, the tips they say no to, "I agree".
  const version = await versionOn(page);
  await chip(page).focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Read the full terms' })).toBeFocused();
  await page.keyboard.press('Tab');
  const tips = page.getByRole('checkbox', { name: 'Email me tips' });
  await expect(tips).toBeFocused();
  await expect(tips).toBeChecked();
  await page.keyboard.press('Space');
  await expect(tips).not.toBeChecked();
  await page.keyboard.press('Tab');
  await expect(agree(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await page.waitForURL(onPath('/dashboard'));
  await expectDashboard(page, code);
  await expectNoAxeViolations(page);
  expect(await agreements(who.id)).toEqual([{ document: 'creator', version }]);
  await page.goto('/dashboard/settings');
  await expect(page.getByRole('switch', { name: 'Tips' })).not.toBeChecked();
  await expect(page.getByRole('switch', { name: 'Recaps' })).toBeChecked();

  // The terms are over. The channel step is not: they can still connect a YouTube channel there
  // (`channel-check.e2e.ts`).
  await page.goto('/join/terms');
  await page.waitForURL(onPath('/dashboard'));
});

test('a YouTube sign-up, by the code in the description, ends on the dashboard too', async ({
  page,
}) => {
  await page.setViewportSize(PHONE);
  const mine = newChannel();
  await onYouTube(mine);
  const who = googlePerson();
  await signInWithGoogle(page, who);
  await page.waitForURL(onPath('/join/channel'));
  await page.getByLabel('Paste your channel link').fill(`youtube.com/@${mine.handle}`);
  await page.getByRole('button', { name: 'Find my channel' }).click();
  await expect(heading(page)).toHaveText('Add this code to your channel');
  const proof = (await chip(page).getAttribute('data-code-chip')) ?? '';
  // The terms wait until a channel is proved.
  await page.goto('/join/terms');
  await page.waitForURL(onPath('/join/channel'));
  await onYouTube({ ...mine, description: `${mine.description} ${proof}` });
  await page.getByRole('button', { name: 'Check now' }).click();
  await page.getByRole('link', { name: 'Continue' }).click();
  await page.waitForURL(onPath('/join/terms'));

  const code = mine.handle.toUpperCase();
  await expect(chip(page)).toHaveAttribute('data-code-chip', code);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await expectNoAxeViolations(page);
  await agree(page).click();
  await page.waitForURL(onPath('/dashboard'));
  await expectDashboard(page, code);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await expectNoAxeViolations(page);
});

test('a new version of the terms asks again at the next sign-in, and only then', async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP);
  const who = twitchPerson();
  await signInWithTwitch(page, who);
  await page.waitForURL(onPath('/join/terms'));
  const version = await versionOn(page);
  await agree(page).click();
  await page.waitForURL(onPath('/dashboard'));

  // The version they agreed to is no longer the one in force: what a new version does.
  await withAdmin(
    (sql) => sql`
      UPDATE terms_acceptances SET version = '0.0.1'
      WHERE user_id = (SELECT user_id FROM oauth_identities WHERE provider_subject = ${who.id})
    `,
  );
  // Not in the middle of a visit.
  await page.goto('/dashboard');
  await expectDashboard(page, who.login.toUpperCase());

  await signInWithTwitch(page, who);
  await page.waitForURL(onPath('/join/terms'));
  await expect(heading(page)).toHaveText('The Creator Terms have changed.');
  // Their code is nothing new.
  await expect(chip(page)).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'close your account' })).toHaveAttribute(
    'href',
    '/dashboard/settings#close-account',
  );
  await expectNoAxeViolations(page);

  // They need not agree to go on: the code works, and the next sign-in asks again.
  await page.getByRole('link', { name: 'Not now' }).click();
  await page.waitForURL(onPath('/dashboard'));
  await expectDashboard(page, who.login.toUpperCase());
  expect(await agreements(who.id)).toEqual([{ document: 'creator', version: '0.0.1' }]);
  await signInWithTwitch(page, who);
  await page.waitForURL(onPath('/join/terms'));
  await agree(page).click();
  await page.waitForURL(onPath('/dashboard'));
  expect(await agreements(who.id)).toEqual([
    { document: 'creator', version: '0.0.1' },
    { document: 'creator', version },
  ]);

  // The next sign-in goes straight to the dashboard.
  await signInWithTwitch(page, who);
  await page.waitForURL(onPath('/dashboard'));
});

test('agreeing to a version that is no longer in force stores nothing and shows the new one', async ({
  page,
}) => {
  const who = twitchPerson();
  await signInWithTwitch(page, who);
  await page.waitForURL(onPath('/join/terms'));
  // The page was opened before the terms changed: the press names the version that was on it.
  await page.route('**/join/terms/agree', (route) => route.continue({ postData: 'version=0.0.1' }));
  const answered = page.waitForResponse('**/join/terms/agree');
  await agree(page).click();
  const answer = await answered;
  expect([answer.status(), answer.headers().location]).toEqual([303, '/join/terms']);
  await expect(heading(page)).toHaveText('This is your code.');
  expect(await versionOn(page)).not.toBe('0.0.1');
  expect(await agreements(who.id)).toEqual([]);
});

test('visitors are sent to sign in', async ({ page }) => {
  for (const path of ['/join/terms', '/dashboard']) {
    await page.goto(path);
    await page.waitForURL(onPath('/join'));
  }
});

test('the reveal: characters fade in one after the other, then the border; at once under reduced motion', async ({
  browser,
}) => {
  // The longest code there is, on the narrowest screen (WCAG 1.4.10).
  const who = twitchPerson(`longest_channel_${randomInt(1000, 10_000)}`);
  const code = who.login.toUpperCase();
  for (const reducedMotion of ['no-preference', 'reduce'] as const) {
    const context = await browser.newContext({
      viewport: { width: 320, height: 640 },
      reducedMotion,
    });
    const page = await context.newPage();
    await signInWithTwitch(page, who);
    await page.waitForURL(onPath('/join/terms'));
    await expect(chip(page)).toHaveAttribute('data-code-chip', code);
    const fades = await chip(page)
      .locator('.sp-code-reveal > *')
      .evaluateAll((characters) =>
        characters.map((c) => {
          const style = getComputedStyle(c);
          return style.animationName === 'none' ? null : style.animationDelay;
        }),
      );
    expect(fades).toHaveLength(code.length);
    if (reducedMotion === 'reduce') {
      expect(new Set(fades)).toEqual(new Set([null]));
      await expect(chip(page)).not.toHaveClass(/sp-copied/);
    } else {
      expect(fades.slice(0, 3)).toEqual(['0s', '0.03s', '0.06s']);
      // The border turns accent, and back.
      await expect(chip(page)).toHaveClass(/sp-copied/);
      await expect(chip(page)).not.toHaveClass(/sp-copied/);
    }
    const noWiderThanThePhone = async () =>
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        320,
      );
    await noWiderThanThePhone();

    // On the dashboard too, where every link still shows the end of the code.
    await agree(page).click();
    await page.waitForURL(onPath('/dashboard'));
    await noWiderThanThePhone();
    for (const game of GAMES) {
      const link = page.locator(`[data-game-link="${game}"] [role="group"]`);
      const field = await link.boundingBox();
      const end = await link.locator('bdi').boundingBox();
      expect((end?.x ?? 999) + (end?.width ?? 0)).toBeLessThanOrEqual(
        (field?.x ?? 0) + (field?.width ?? 0),
      );
    }
    // The next round signs up again.
    await withAdmin(
      (sql) => sql`
        DELETE FROM terms_acceptances
        WHERE user_id = (SELECT user_id FROM oauth_identities WHERE provider_subject = ${who.id})
      `,
    );
    await context.close();
  }
});
