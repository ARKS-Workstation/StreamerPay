import { expect, test } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { asFounder } from './support/db';
import { withMetrics } from './support/metrics';

/** The console's metrics page (plan 11.8, design 7.2 Metrics): tiles over tables, no charts. */
test('shows who engaged by week and who posted by month, with open windows as open', async ({
  browser,
}) => {
  for (const width of [1440, 375]) {
    const context = await asFounder(browser, {
      viewport: { width, height: 900 },
      locale: 'en-US',
      timezoneId: 'UTC',
    });
    const page = await context.newPage();
    await withMetrics(() => page.goto('/console/metrics'));
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Metrics');

    const engagement = page.getByRole('list', { name: 'Lead engagement in short' });
    await expect(engagement.getByRole('listitem')).toHaveText([
      /^Lead engagement10\.0%engaged within 14 days of E1: 30 of 300 leads$/,
      /^Fast signals6\.0%engaged within 72 hours of E1: 25 of 420 leads$/,
    ]);
    // The latest week first. Other checks may have sent first emails in the one that runs.
    const weeks = page.getByRole('table', { name: 'Lead engagement by week' });
    const cells = (table: typeof weeks, row: number) =>
      table.getByRole('row').nth(row).getByRole('cell').allInnerTexts();
    const last = (await weeks.getByRole('row').count()) - 1;
    expect((await cells(weeks, last - 2)).slice(1)).toEqual(['120', '6', 'open', '6', '5.0%']);
    expect((await cells(weeks, last - 1)).slice(1)).toEqual(['160', '17', '10.6%', '11', '6.9%']);
    expect((await cells(weeks, last)).slice(1)).toEqual(['140', '13', '9.3%', '8', '5.7%']);

    const posting = page.getByRole('list', { name: 'Posting streamers in short' });
    await expect(posting.getByRole('listitem')).toHaveText([
      /^Posting streamers9in \w+( \d+)?$/,
      /^Sales per posting streamer2\.33credited, in \w+( \d+)?: 21 in all$/,
    ]);
    const months = page.getByRole('table', { name: 'Posting streamers by month' });
    await expect(months.getByRole('row')).toHaveCount(5);
    expect(await cells(months, 1)).toEqual([
      expect.stringMatching(/so far$/),
      expect.any(String),
      expect.any(String),
      'open',
    ]);
    expect((await cells(months, 2)).slice(1)).toEqual(['9', '21', '2.33']);
    expect((await cells(months, 3)).slice(1)).toEqual(['0', '0', '—']);
    expect((await cells(months, 4)).slice(1)).toEqual(['4', '0', '0.00']);

    // Long ago, so that nobody else of these checks is in the last month of either table.
    const lastOf = async (name: string) => {
      const table = page.getByRole('table', { name });
      return (await cells(table, (await table.getByRole('row').count()) - 1)).slice(1);
    };
    expect(await lastOf('Conversion before the launch by month')).toEqual(['5', '3', '60.0%']);
    expect(await lastOf('Repeat sellers by month')).toEqual(['4', '1', '25.0%']);
    await expect(page.getByRole('list', { name: 'Repeat sellers in short' })).toContainText(
      'sold again within 60 days: ',
    );

    // Compact, as all of the console's tables (design 7.2).
    expect((await weeks.getByRole('row').nth(1).boundingBox())?.height).toBe(32);
    // Row by row with the keyboard, also when the table is wider than a phone.
    await weeks.getByRole('row').nth(1).focus();
    await page.keyboard.press('j');
    await expect(weeks.getByRole('row').nth(2)).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await expectNoAxeViolations(page);

    // The two views behind it, and the way back.
    for (const [link, title] of [
      ['How long activation takes', 'Days to activation'],
      ['What came of the invite links', 'Invites'],
    ] as const) {
      await page.getByRole('link', { name: link }).click();
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(title);
      await expectNoAxeViolations(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      await page
        .locator('main')
        .getByRole('link', { name: /activation rate|all metrics/ })
        .click();
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Metrics');
    }
    await context.close();
  }
});
