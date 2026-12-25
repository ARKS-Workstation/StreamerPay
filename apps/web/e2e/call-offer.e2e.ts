import { expect, test } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { dashboardOf, newCreator } from './support/creator';
import { withAdmin } from './support/db';
import { sideways } from './support/sideways';

/** The offer of a call with a founder (plan 9.1, T35, P35; design 7.2 Optional-call card). */

const DESKTOP = { width: 1440, height: 1000 };

test('a creator whom many follow can book a call with a founder, or close the offer for good', async ({
  browser,
}) => {
  const creator = await newCreator();
  const followed = (by: number) =>
    withAdmin(async (sql) => {
      await sql`UPDATE creators SET tier = 'full' WHERE id = ${creator.creatorId}`;
      await sql`
        UPDATE channels SET followers = ${by}, followers_at = now()
        WHERE creator_id = ${creator.creatorId}
      `;
    });
  await followed(999);
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await page.goto('/dashboard');
  await expect(page.locator('[data-invite-card]')).toBeVisible();
  const card = page.locator('[data-call-card]');
  await expect(card).toHaveCount(0);

  await followed(1_000);
  await page.reload();
  await expect(card.getByRole('heading', { name: 'Want to talk?' })).toBeVisible();
  await expect(card).toContainText('It’s optional');
  await expect(card.getByRole('link', { name: 'Book a 15-20 minute call' })).toHaveAttribute(
    'href',
    'https://calls.example.com/founder',
  );
  await expectNoAxeViolations(page);
  for (const width of [375, 320]) {
    await page.setViewportSize({ width, height: 812 });
    expect(await sideways(page), `${width}px`).toEqual([]);
  }

  // With the keyboard alone. The page has to have taken over before a key does anything.
  const close = card.getByRole('button', { name: 'Close this offer' });
  const saved = page.waitForResponse((answer) => answer.url().endsWith('/settings/save'));
  await expect(async () => {
    await close.press('Enter', { timeout: 1_000 }).catch(() => undefined);
    await expect(card).toHaveCount(0, { timeout: 500 });
  }).toPass();
  expect((await saved).status()).toBe(204);
  await page.reload();
  await expect(page.locator('[data-invite-card]')).toBeVisible();
  await expect(card).toHaveCount(0);
  await page.context().close();
});
