import { readFile } from 'node:fs/promises';

import { expect, test } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { asFounder, withAdmin } from './support/db';
import { checkedMoney, uncheckMoney } from './support/money-checks';
import { sideways } from './support/sideways';
import { NEEDS_QUEUE } from './support/tags';

/** Whether Stripe, the orders and the ledger agree, and the accountant's file (plan 5.7, 14.2). */

const DESKTOP = { width: 1280, height: 1000 };

test.describe('the reconciliation page', { tag: NEEDS_QUEUE }, () => {
  test.afterEach(uncheckMoney);

  test('lists what does not add up, and leads to it in the queue', async ({ browser }) => {
    await checkedMoney('wrong');
    const context = await asFounder(browser, { viewport: DESKTOP });
    const page = await context.newPage();
    await page.goto('/console/reconciliation');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Reconciliation');
    await expect(page.getByRole('list', { name: 'When we last looked' })).toContainText(
      '12,480 orders the last time',
    );
    const table = page.getByRole('table', { name: 'What does not add up' });
    await expect(table.getByRole('row')).toHaveCount(4);
    const twice = table.getByRole('row').filter({ hasText: 'More of a payment went back' });
    await expect(twice).toContainText('Ledger check');
    await expectNoAxeViolations(page);

    // From the keyboard, as in every table of the console.
    await twice.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/console\/queue\/[0-9a-f-]{36}$/);
    await expect(page.getByRole('heading', { level: 2, name: /^More of a payment/ })).toBeVisible();
    await expect(page.getByText('Taken by the bank')).toBeVisible();
    // The order it was about is not there any more, so the check finds nothing.
    await expect(
      page.getByText('This is right again, and nobody has to do anything.'),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Leave it as it is' })).toBeVisible();
    await expectNoAxeViolations(page);
    await context.close();
  });

  test('says when everything adds up, and that nothing was checked yet', async ({ browser }) => {
    const context = await asFounder(browser, { viewport: DESKTOP });
    const page = await context.newPage();
    await checkedMoney('well');
    await page.goto('/console/reconciliation');
    await expect(page.getByText('Everything adds up.')).toBeVisible();
    await uncheckMoney();
    await page.reload();
    await expect(page.getByText('Nothing was checked yet.')).toBeVisible();
    await expect(page.getByText('Not yet')).toHaveCount(3);
    await context.close();
  });

  test('gives the ledger of some days as a file', async ({ browser }) => {
    const context = await asFounder(browser, { viewport: DESKTOP });
    const page = await context.newPage();
    await page.goto('/console/reconciliation');
    const from = page.getByLabel('From', { exact: true });
    const to = page.getByLabel('To', { exact: true });
    // The days of last month, to begin with.
    const now = new Date();
    const last = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0));
    const day = last.toISOString().slice(0, 10);
    await expect(from).toHaveValue(`${day.slice(0, 8)}01`);
    await expect(to).toHaveValue(day);

    // A range that is none goes nowhere, and says why.
    await from.fill('2025-03-31');
    await to.fill('2025-03-01');
    await page.getByRole('button', { name: 'Download totals' }).click();
    await expect(page.getByText('Choose a last day that is not before the first.')).toBeVisible();
    await expect(to).toBeFocused();
    await expect(to).toHaveAttribute('aria-invalid', 'true');
    await expectNoAxeViolations(page);

    await from.fill('2025-03-01');
    await to.fill('2025-03-31');
    for (const [button, name, first] of [
      ['Download totals', 'streamerpay-totals-2025-03-01-to-2025-03-31.csv', 'From,To,Publisher,'],
      [
        'Download every posting',
        'streamerpay-postings-2025-03-01-to-2025-03-31.csv',
        'Time (UTC),What,Publisher,Game,Order,Reference,',
      ],
    ] as const) {
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: button }).click(),
      ]);
      expect(download.suggestedFilename()).toBe(name);
      const text = await readFile(await download.path(), 'utf8');
      expect(text.startsWith(`\uFEFF${first}`)).toBe(true);
      const said = page.getByRole('status').filter({ hasText: 'on its way to your downloads' });
      await expect(said).toBeVisible();
    }
    // It is on record who took what, and the founder is still on the page.
    await expect(page).toHaveURL('/console/reconciliation');
    const taken = await withAdmin(
      (sql) => sql<{ after: unknown }[]>`
        SELECT after FROM audit_log WHERE action = 'ledger.export' ORDER BY id DESC LIMIT 2
      `,
    );
    expect(taken.map(({ after }) => after)).toEqual([
      { file: 'postings', from: '2025-03-01', to: '2025-03-31' },
      { file: 'totals', from: '2025-03-01', to: '2025-03-31' },
    ]);
    await context.close();
  });

  test('fits a phone', async ({ browser }) => {
    await checkedMoney('wrong');
    const context = await asFounder(browser, { viewport: { width: 320, height: 720 } });
    const page = await context.newPage();
    await page.goto('/console/reconciliation');
    await expect(page.getByRole('table', { name: 'What does not add up' })).toBeVisible();
    expect(await sideways(page)).toEqual([]);
    await expectNoAxeViolations(page);
    // Without a script the server says what is wrong with the days.
    await page.goto('/console/reconciliation?range=order');
    await expect(page.getByText('Choose a last day that is not before the first.')).toBeVisible();
    await context.close();
  });
});
