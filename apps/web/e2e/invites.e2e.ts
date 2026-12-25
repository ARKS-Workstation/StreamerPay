import { devices, expect, test, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { dashboardOf, goLive, newCreator } from './support/creator';
import { E2E_PORT } from './support/db';
import { E2E_IP_HEADER } from './support/state';

/** How a streamer's invites unlock (plan 12.2, T49), and where they are from then on (9.4, 9.9). */

const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 375, height: 812 };
const ORIGIN = `http://localhost:${E2E_PORT}`;
/** No visit is counted for a browser that says it is headless. */
const { userAgent } = devices['Desktop Chrome'];

const copied = (page: Page) => page.evaluate(() => navigator.clipboard.readText());
const sideways = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test('T49 a viewer who opens the link during a stream unlocks the invites', async ({ browser }) => {
  const creator = await newCreator();
  const invite = `${ORIGIN}/join?ref=${creator.code}`;
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await page.goto('/dashboard');
  const card = page.locator('[data-invite-card]');
  await expect(card).toHaveAttribute('data-invite-card', 'locked');
  await expect(card).toContainText('Go live with your own link once to unlock invites.');
  await expect(card.getByRole('button')).toHaveCount(0);

  await goLive(creator);
  const viewer = await browser.newContext({
    userAgent,
    extraHTTPHeaders: { [E2E_IP_HEADER]: '203.0.113.31' },
  });
  const theirs = await viewer.newPage();
  await theirs.goto(`/games/horror?code=${creator.code}`);
  await expect(async () => {
    await page.reload();
    await expect(card).toHaveAttribute('data-invite-card', 'unlocked', { timeout: 1_000 });
  }).toPass();

  await expect(card).toContainText(
    'When someone buys with their code, we pay you 5% of that sale after sales tax and card fees. It never comes out of what they earn.',
  );
  await card.getByRole('button', { name: 'Copy Invite link' }).click();
  expect(await copied(page)).toBe(invite);
  await card.getByRole('button', { name: 'Copy a ready-to-send DM' }).click();
  await expect(card.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
  const message = await copied(page);
  expect(message.split('\n')).toContain(invite);
  expect(message).toContain('StreamerPay pays me 5% of each sale after sales tax and card fees.');
  await expectNoAxeViolations(page);

  // The Invite page has what the card has, and the texts to read before they are sent.
  await page.goto('/dashboard/invite');
  await expect(page.getByRole('heading', { level: 1, name: 'Invite' })).toBeVisible();
  await expect(card).toHaveAttribute('data-invite-card', 'unlocked');
  await page.getByRole('button', { name: 'Copy Message for a DM' }).click();
  expect(await copied(page)).toBe(message);
  await page.getByRole('button', { name: 'Copy Referral line' }).click();
  const line = await copied(page);
  expect(line).toMatch(/^If you join with my link and people buy with your code, /);
  expect(message.endsWith(line)).toBe(true);
  await expectNoAxeViolations(page);
  for (const path of ['/dashboard/invite', '/dashboard']) {
    await page.goto(path);
    for (const width of [PHONE.width, 320]) {
      await page.setViewportSize({ ...PHONE, width });
      expect(await sideways(page), `${path} at ${width}px`).toBeLessThanOrEqual(0);
    }
  }
  await page.context().close();

  // Their own page leads other streamers to the same place, which keeps the code (P26).
  await theirs.goto(`/c/${creator.handle}`);
  const footer = theirs.locator('[data-invite]');
  await expect(footer).toContainText(
    'Stream our games, get 30% of each sale after sales tax and card fees.',
  );
  await expect(footer).toContainText('earns a referral share, paid by us.');
  await expectNoAxeViolations(theirs);
  await footer.getByRole('link').click();
  await expect(theirs).toHaveURL(invite);
  await expect(theirs.locator('input[name="ref"]')).toHaveValue(creator.code);
  await viewer.close();
});

test('a streamer whose invites are locked has none on their page', async ({ page }) => {
  await page.goto('/c/maya');
  await expect(page.getByRole('heading', { level: 1, name: 'Maya' })).toBeVisible();
  await expect(page.locator('[data-invite]')).toHaveCount(0);
});
