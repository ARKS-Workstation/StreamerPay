import { expect, test, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { asFounder, setBanner } from './support/db';

/**
 * The status banner (plan 3.8, design 7.2 Banner) through the M0.25 switch: a founder's change
 * shows under the header in every layout within 10 seconds, and hiding it clears every layout.
 * These checks change what every page shows, so the `banner` project runs them on their own,
 * after the others (playwright.config.ts), one at a time.
 */
test.describe.configure({ mode: 'serial' });

const LAYOUTS = ['/dev/public', '/dashboard/dev', '/console/dev'] as const;
const MESSAGE = 'Payouts are running late today. Nothing is lost.';
/** The switch cache plus a margin: a change shows within 10 seconds (plan 3.8, M0.25). */
const WITHIN_MS = 10_000;

async function reloadUntil(page: Page, path: string, check: () => Promise<void>): Promise<void> {
  await expect(async () => {
    await page.goto(path);
    await check();
  }).toPass({ timeout: WITHIN_MS, intervals: [250, 500, 1000] });
}

test.afterAll(async () => {
  await setBanner(null);
});

test('shows a founder’s banner under the header in every layout within 10 seconds', async ({
  browser,
}) => {
  // Signed in as a founder, so the console's layout is there too.
  const context = await asFounder(browser, { viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const changedAt = Date.now();
  await setBanner({ message: MESSAGE, level: 'warning', link: '/help' });
  for (const path of LAYOUTS) {
    const banner = page.locator('[data-status-banner]');
    await reloadUntil(page, path, async () => {
      await expect(banner).toContainText(MESSAGE, { timeout: 1000 });
    });
    expect(Date.now() - changedAt).toBeLessThan(WITHIN_MS + 5_000);
    await expect(banner.getByRole('status')).toBeVisible();
    await expect(banner.getByRole('link', { name: 'Details' })).toHaveAttribute('href', '/help');
    // Under the header (or the top bar): nothing but the page comes between it and its bar.
    const place = await banner.evaluate((el) => {
      const bar = el.parentElement?.querySelector(':scope > header');
      const main = el.parentElement?.querySelector(':scope > main');
      return {
        afterBar: bar ? Boolean(bar.compareDocumentPosition(el) & 4) : 'no bar here',
        beforeMain: Boolean(main && el.compareDocumentPosition(main) & 4),
      };
    });
    expect({ path, ...place }).toEqual({
      path,
      afterBar: path === '/console/dev' ? 'no bar here' : true,
      beforeMain: true,
    });
    const width = await banner.evaluate((el) => el.getBoundingClientRect().width);
    const column = await banner.evaluate(
      (el) => el.parentElement?.getBoundingClientRect().width ?? 0,
    );
    expect(width).toBe(column);
    await expectNoAxeViolations(page);
  }
  await context.close();
});

test('reaches the banner by keyboard right after the header, and dismisses a warning', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await reloadUntil(page, '/dev/public', async () => {
    await expect(page.locator('[data-status-banner]')).toContainText(MESSAGE, { timeout: 1000 });
  });
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link').last().focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Details' })).toBeFocused();
  await page.keyboard.press('Tab');
  const dismiss = page.getByRole('button', { name: 'Dismiss' });
  await expect(dismiss).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-status-banner]')).toBeEmpty();
});

test('keeps a danger banner on screen: it cannot be dismissed', async ({ browser }) => {
  const context = await asFounder(browser);
  const page = await context.newPage();
  await setBanner({
    message: 'Checkout is paused. Nothing was charged.',
    level: 'danger',
    link: null,
  });
  for (const path of LAYOUTS) {
    const banner = page.locator('[data-status-banner]');
    await reloadUntil(page, path, async () => {
      await expect(banner).toContainText('Checkout is paused.', { timeout: 1000 });
    });
    await expect(banner.getByRole('alert')).toBeVisible();
    await expect(banner.getByRole('button', { name: 'Dismiss' })).toHaveCount(0);
    await expect(banner.getByRole('link')).toHaveCount(0);
  }
  await context.close();
});

test('shows and hides the banner from the console, with a reason', async ({ browser }) => {
  const context = await asFounder(browser);
  const page = await context.newPage();
  await page.goto('/console/switches');
  await page.getByLabel('Message').fill('Downloads are slow right now. Nothing is lost.');
  await page.getByRole('radio', { name: 'Warning' }).check();
  // "Update banner" while one is already showing (the danger check before this one).
  await page.getByRole('button', { name: /^(Show|Update) banner$/ }).click();
  const show = page.getByRole('dialog', { name: 'Show this banner on every page?' });
  await expect(show).toContainText('as warning within 10 seconds');
  await show.getByLabel('Reason').fill('CDN incident');
  await show.getByRole('button', { name: 'Show banner' }).click();
  await expect(show).toHaveCount(0);
  await reloadUntil(page, '/dev/public', async () => {
    await expect(page.locator('[data-status-banner]')).toContainText('Downloads are slow', {
      timeout: 1000,
    });
  });

  await page.goto('/console/switches');
  await page.getByRole('button', { name: 'Hide banner' }).click();
  const hide = page.getByRole('dialog', { name: 'Hide the banner?' });
  await hide.getByLabel('Reason').fill('CDN recovered');
  await hide.getByRole('button', { name: 'Hide banner' }).click();
  await expect(hide).toHaveCount(0);
  await reloadUntil(page, '/dev/public', async () => {
    await expect(page.locator('[data-status-banner]')).toHaveCount(0, { timeout: 1000 });
  });
  await context.close();
});

test('clears every layout once the founder hides it', async ({ browser }) => {
  const context = await asFounder(browser);
  const page = await context.newPage();
  await setBanner(null);
  for (const path of LAYOUTS) {
    await reloadUntil(page, path, async () => {
      await expect(page.locator('[data-status-banner]')).toHaveCount(0, { timeout: 1000 });
    });
    await expect(page.locator('main#main')).toBeVisible();
  }
  await context.close();
});
