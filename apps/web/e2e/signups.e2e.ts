import { randomInt } from 'node:crypto';

import { expect, test, type Page } from '@playwright/test';
import { setSwitch, signInCreator, SIGNUPS_OPEN } from '@sp/db';

import { expectNoAxeViolations } from './support/axe';
import { asFounder, e2eState, withAdmin } from './support/db';

/**
 * The `signups_open` setting (M1a.28, plan 17.2): a founder closes sign-ups in the console with a
 * reason; `/join` then has no sign-in buttons and nobody new gets in, while a creator still can.
 * It changes what every visitor sees, so it runs in the `banner` project, after the rest.
 */
test.describe.configure({ mode: 'serial' });

/** A change shows within 10 seconds (the switch cache, plan 3.8). */
const WITHIN_MS = 10_000;

const someone = () => {
  const n = randomInt(1_000_000_000);
  return { id: String(n), login: `closed${n}`, email: `closed.${n}@example.test` };
};
/** A creator from when sign-ups were open. */
const creator = someone();

test.beforeAll(async () => {
  await withAdmin((sql) =>
    signInCreator(sql, {
      provider: 'twitch',
      subject: creator.id,
      email: creator.email,
      scopes: ['user:read:email'],
      channel: {
        platform: 'twitch',
        platformChannelId: creator.id,
        displayName: creator.login,
        name: creator.login,
      },
      lead: null,
      inviterId: null,
      signupsOpen: true,
      now: new Date(),
    }),
  );
});

test.afterAll(async () => {
  await withAdmin((sql) =>
    setSwitch(sql, SIGNUPS_OPEN, true, {
      founderId: e2eState().founderUserId,
      reason: 'UI check: leave sign-ups open',
    }),
  );
});

/** Fills in the stand-in Twitch's sign-in page. */
async function atTwitch(page: Page, who: ReturnType<typeof someone>): Promise<void> {
  await page.getByLabel('Twitch ID').fill(who.id);
  await page.getByLabel('Login').fill(who.login);
  await page.getByLabel('Display name').fill(who.login);
  await page.getByLabel('Email').fill(who.email);
  await page.getByRole('button', { name: 'Authorize' }).click();
}

test('a founder closes sign-ups, with a reason', async ({ browser }) => {
  const context = await asFounder(browser);
  const page = await context.newPage();
  await page.goto('/console/switches');
  const row = page.locator(`[data-switch="${SIGNUPS_OPEN}"]`);
  await expect(row.getByText('Open', { exact: true })).toBeVisible();
  await row.getByRole('switch', { name: 'Sign-ups' }).click();
  const dialog = page.getByRole('dialog', { name: 'Close sign-ups?' });
  await expect(dialog).toContainText('Creators who have an account can still sign in.');
  await dialog.getByLabel('Reason').fill('UI check: closed');
  await dialog.getByRole('button', { name: 'Close sign-ups' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(row.getByText('Closed', { exact: true })).toBeVisible();

  // Whoever sends the emails that lead to /join is told.
  await page.goto('/console/leads');
  await expect(page.getByText('Sign-ups are closed:')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open sign-ups' })).toHaveAttribute(
    'href',
    '/console/switches',
  );
  await context.close();
});

test('while closed, nobody new gets in and a creator still does', async ({ page }) => {
  await expect(async () => {
    await page.goto('/join');
    await expect(page.locator('[data-signups="closed"]')).toBeVisible({ timeout: 500 });
  }).toPass({ timeout: WITHIN_MS });
  await expect(page.getByRole('button', { name: /^Sign in with/ })).toHaveCount(0);
  await expectNoAxeViolations(page);

  const stranger = someone();
  const twitch = page.locator('main').getByRole('link', { name: 'Twitch' });
  await twitch.click();
  await atTwitch(page, stranger);
  await page.waitForURL((url) => url.searchParams.get('signin') === 'not_open');
  await expect(
    page.getByText(/sign-ups aren’t open right now, so nothing was set up/),
  ).toBeVisible();
  const [made] = await withAdmin(
    (sql) => sql`SELECT count(*)::int AS n FROM users WHERE email_normalized = ${stranger.email}`,
  );
  expect(made).toEqual({ n: 0 });

  await twitch.click();
  await atTwitch(page, creator);
  await page.waitForURL((url) => url.pathname === '/join/terms');
});

test('opening them again says the texts are drafts, and brings the buttons back', async ({
  browser,
  page,
}) => {
  const context = await asFounder(browser);
  const console = await context.newPage();
  await console.goto('/console/switches');
  const row = console.locator(`[data-switch="${SIGNUPS_OPEN}"]`);
  await row.getByRole('switch', { name: 'Sign-ups' }).click();
  const dialog = console.getByRole('dialog', { name: 'Open sign-ups?' });
  await expect(dialog).toContainText('The Creator Terms and the Privacy Policy are still drafts.');
  await dialog.getByLabel('Reason').fill('UI check: open again');
  await dialog.getByRole('button', { name: 'Open sign-ups' }).click();
  await expect(row.getByText('Open', { exact: true })).toBeVisible();
  await expect(async () => {
    await page.goto('/join');
    await expect(page.getByRole('button', { name: 'Sign in with Twitch' })).toBeVisible({
      timeout: 500,
    });
  }).toPass({ timeout: WITHIN_MS });
  const audit = await withAdmin(
    (sql) => sql<{ reason: string }[]>`
      SELECT reason FROM audit_log WHERE entity = ${`runtime_switch:${SIGNUPS_OPEN}`} ORDER BY at
    `,
  );
  expect(audit.map((row) => row.reason)).toEqual(['UI check: closed', 'UI check: open again']);
  await context.close();
});
