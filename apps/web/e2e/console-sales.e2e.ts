import { expect, type Page } from '@playwright/test';
import { seedSale } from '@sp/db/money-fixtures';

import { expectNoAxeViolations } from './support/axe';
import { dashboardOf, newCreator, type E2eCreator } from './support/creator';
import { withAdmin } from './support/db';
import { founderTest as test } from './support/fixtures';
import { press } from './support/press';
import { sideways } from './support/sideways';
import { NEEDS_QUEUE } from './support/tags';

/**
 * What a founder does about single sales of a creator (Creator Terms 8.4, 8.6, 27.2, 28.4): takes one
 * back that was fraud, credits it when that was wrong, and holds some while they look into them.
 */

const HOUR = 3_600_000;
const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 375, height: 812 };

/** Three sales with their code, an hour apart, the newest an hour ago. */
const withSales = async (): Promise<E2eCreator> => {
  const creator = await newCreator();
  await withAdmin(async (sql) => {
    for (const hours of [3, 2, 1]) {
      await seedSale(sql, { code: creator.code, at: new Date(Date.now() - hours * HOUR) });
    }
  });
  return creator;
};
const main = (page: Page) => page.getByRole('main');
const button = (page: Page, name: string) => main(page).getByRole('button', { name, exact: true });
const view = (page: Page, name: RegExp) =>
  page.getByRole('list', { name: 'Which sales' }).getByRole('link', { name });
const CREDITED = /^Credited/;
const NOT_CREDITED = /^Not credited/;
const rows = (page: Page) => page.getByRole('table', { name: 'Sales' }).locator('[data-row]');
const dialogOf = (page: Page) => page.getByRole('dialog');
const preview = (page: Page) => dialogOf(page).locator('[data-notice]');

test('takes a sale back, and credits it when that was wrong; the creator reads both', async ({
  page,
  browser,
}) => {
  const maya = await withSales();
  await page.setViewportSize(DESKTOP);
  await page.goto(`/console/creators/${maya.creatorId}`);
  await page.getByRole('link', { name: 'Look through them' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Sales of');
  await expect(rows(page)).toHaveCount(3);
  await expect(view(page, CREDITED)).toHaveAttribute('aria-current', 'true');
  await expect(view(page, CREDITED)).toContainText('3');

  await press(button(page, 'Take back'));
  await expect(page.getByRole('alert').filter({ hasText: 'Pick at least one' })).toBeVisible();
  await rows(page).first().getByRole('checkbox').check();
  await expect(page.getByText('1 picked.')).toBeVisible();
  await button(page, 'Take back').click();
  const dialog = dialogOf(page);
  await expect(dialog).toHaveAccessibleName('Take back: 1 sale');
  await dialog.getByRole('button', { name: 'Take back' }).click();
  await expect(dialog.getByLabel('What was it?')).toBeFocused();
  await dialog.getByLabel('What was it?').selectOption('Paid with a stolen card');
  await expect(preview(page)).toContainText('We took back the commission on a sale');
  await expect(preview(page)).toContainText('It was paid with a stolen card');
  await dialog.getByLabel('Reason').fill('Stripe says so');
  await expectNoAxeViolations(page);
  await dialog.getByRole('button', { name: 'Take back' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(/^Took back a sale of /)).toBeVisible();
  await expect(rows(page)).toHaveCount(2);

  await view(page, NOT_CREDITED).click();
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).first()).toContainText('Fraud: stolen card');
  await expect(rows(page).first()).toContainText('$0.00');
  // From the keyboard, too: `x` picks the row that has it.
  await rows(page).first().focus();
  await page.keyboard.press('x');
  await button(page, 'Credit').click();
  await expect(preview(page)).toContainText('We looked again, and we were wrong.');
  await dialog.getByLabel('Reason').fill('It was their aunt');
  await dialog.getByRole('button', { name: 'Credit' }).click();
  await expect(page.getByText(/^Credited a sale of /)).toBeVisible();
  await expect(rows(page)).toHaveCount(0);

  const dashboard = await dashboardOf(browser, maya);
  await dashboard.goto('/dashboard/notices');
  const told = dashboard.getByRole('main');
  await expect(told).toContainText('We took back the commission on a sale');
  await expect(told).toContainText('A sale counts for you after all');
  await expect(told).not.toContainText('aunt');
  await dashboard.context().close();
});

test(
  'holds sales to look into them, and lets them go, on a phone',
  { tag: NEEDS_QUEUE },
  async ({ page }) => {
    const maya = await withSales();
    await page.setViewportSize(PHONE);
    await page.goto(`/console/creators/${maya.creatorId}/sales`);
    await expect(rows(page)).toHaveCount(3);
    for (const index of [0, 1]) await rows(page).nth(index).getByRole('checkbox').check();
    await press(button(page, 'Put on hold'));
    const dialog = dialogOf(page);
    await expect(dialog).toHaveAccessibleName('Put on hold: 2 sales');
    await expect(preview(page)).toHaveCount(0);
    await dialog.getByLabel('Reason').fill('Two in one minute');
    await expectNoAxeViolations(page);
    await dialog.getByRole('button', { name: 'Put on hold' }).click();
    await expect(page.getByText(/^Put 2 sales: .* on hold\.$/)).toBeVisible();
    await expect(rows(page).first()).toContainText('On hold');
    expect(await sideways(page)).toEqual([]);

    // The founders find it in the queue, and cannot call it fraud before they have decided about these.
    await page.goto('/console/queue');
    await expect(
      page.getByText('A founder holds sales of this streamer to look into them').first(),
    ).toBeVisible();

    await page.goto(`/console/creators/${maya.creatorId}/sales?view=held`);
    await expect(rows(page)).toHaveCount(2);
    for (const index of [0, 1]) await rows(page).nth(index).getByRole('checkbox').check();
    await button(page, 'Release').click();
    await dialog.getByLabel('Reason').fill('A raid');
    await dialog.getByRole('button', { name: 'Release' }).click();
    await expect(rows(page)).toHaveCount(0);
    await expect(page.getByText('None here.')).toBeVisible();
  },
);
