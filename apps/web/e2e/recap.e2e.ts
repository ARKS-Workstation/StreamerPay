import { expect, test } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { dashboardOf, newCreator, streams } from './support/creator';
import { withAdmin } from './support/db';
import { recapped } from './support/money';
import { press } from './support/press';
import { sideways } from './support/sideways';

/** The recap of a stream on the dashboard (plan 9.10, T42; design 7.2 Recap card, 8.1). */

test('T42 Home has the recap of the last stream until the next one, and Content keeps it', async ({
  browser,
}) => {
  const creator = await newCreator();
  await withAdmin((sql) => recapped(sql, creator));
  const page = await dashboardOf(browser, creator, { viewport: { width: 1440, height: 1000 } });
  await page.goto('/dashboard');
  const card = page.locator('[data-recap]');
  await expect(card.getByRole('heading', { level: 2 })).toHaveText(
    'Last stream: NIGHT SHIFT, the attic with the lights off',
  );
  await expect(card.getByRole('definition')).toHaveText([
    '2your average: 1',
    '$15.24your average: $7.62',
  ]);
  // It is as far to a payout as the bar says further down.
  const line = '1 more Horror game sale to your payout';
  await expect(card.locator('[data-recap-payout]')).toHaveText(line);
  await expect(page.locator('[data-payout-bar]')).toContainText(line);
  await expectNoAxeViolations(page);
  for (const width of [375, 320]) {
    await page.setViewportSize({ width, height: 812 });
    expect(await sideways(page), `${width}px`).toEqual([]);
  }

  // Streamer-safe mode hides what it brought, and not how many there were.
  await page.setViewportSize({ width: 1440, height: 1000 });
  await press(page.getByRole('switch', { name: 'Streamer-safe mode' }));
  await expect(card.locator('[data-money="masked"]')).toHaveCount(2);
  await expect(card).toContainText('your average: 1');
  await expect(card).not.toContainText('15.24');
  await press(page.getByRole('switch', { name: 'Streamer-safe mode' }));
  await expect(card).toContainText('$15.24');

  await page.goto('/dashboard/content');
  const rows = page.locator('[data-content]');
  await expect(rows.nth(0).locator('dl')).toContainText('Sales in its recap2your average: 1');
  await expect(rows.nth(1).locator('dl')).toContainText('Pending$7.62');
  await expect(rows.nth(1).locator('dl')).not.toContainText('average');
  await expectNoAxeViolations(page);
  for (const width of [375, 320]) {
    await page.setViewportSize({ width, height: 812 });
    expect(await sideways(page), `${width}px`).toEqual([]);
  }

  // The next stream begins, and the card makes room for it.
  await streams(creator, 'horror');
  await page.goto('/dashboard');
  await expect(page.getByRole('heading', { level: 1, name: 'Home' })).toBeVisible();
  await expect(card).toHaveCount(0);
  await page.context().close();
});
