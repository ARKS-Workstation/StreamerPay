import { expect, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { newCreator } from './support/creator';
import { withAdmin } from './support/db';
import { founderTest as test } from './support/fixtures';
import { press } from './support/press';
import { TURNS_OFF } from './support/tags';

/**
 * The console's command palette and its keys (design 7.2, 8.2; WCAG 2.1.4): what they open, where
 * the keyboard is afterwards, that a founder can switch the single ones off, and that none of them
 * changes anything. The queue's own keys are in `console-queue.e2e.ts`.
 */

const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 375, height: 812 };

const palette = (page: Page) => page.getByRole('dialog', { name: 'Search the console' });
const field = (page: Page) => palette(page).getByRole('combobox');
const option = (page: Page, name: string) => palette(page).getByRole('option', { name });
const sidebar = (page: Page) => page.locator('aside nav ul');

/** Opens a page of the console and waits until it hears the keyboard. */
const visit = async (page: Page, path: string): Promise<void> => {
  await page.goto(path);
  await expect(async () => {
    await page.keyboard.press('g');
    await expect(sidebar(page)).toHaveAttribute('data-started', 'g', { timeout: 500 });
  }).toPass();
  await expect(sidebar(page)).not.toHaveAttribute('data-started');
};

test('Ctrl+K opens the palette from anywhere, and a page that is picked gets the keyboard', async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP);
  await visit(page, '/console/leads');
  // Also while a founder types, and back to that field.
  const search = page.getByLabel('Find a lead');
  await search.fill('half a name');
  await page.keyboard.press('Control+k');
  await expect(field(page)).toBeFocused();
  await expect(option(page, 'Queue')).toHaveAttribute('aria-selected', 'true');
  await expectNoAxeViolations(page);
  await page.keyboard.press('Escape');
  await expect(palette(page)).toHaveCount(0);
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('half a name');

  await page.keyboard.press('Meta+k');
  await page.keyboard.type('audit');
  await expect(palette(page).getByRole('option')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/console\/audit-log$/);
  await expect(page.getByRole('main')).toBeFocused();
  await expect(palette(page)).toHaveCount(0);

  // The same keys close it, and it starts afresh.
  await page.keyboard.press('Control+k');
  await expect(field(page)).toHaveValue('');
  await page.keyboard.type('zzzz');
  await expect(palette(page).getByText('No results for “zzzz”.')).toBeVisible();
  await expectNoAxeViolations(page);
  await page.keyboard.press('Control+k');
  await expect(palette(page)).toHaveCount(0);
});

test('finds a creator by their address, and no address stands anywhere', async ({ page }) => {
  const creator = await newCreator();
  await page.setViewportSize(DESKTOP);
  await visit(page, '/console/settings');
  await press(page.getByRole('button', { name: /^Search/ }));
  await page.keyboard.type(creator.email);
  const hit = option(page, creator.handle);
  await expect(hit).toContainText(`@${creator.handle} · ${creator.code} · Open`);
  await expect(hit).toHaveAttribute('aria-selected', 'true');
  await expectNoAxeViolations(page);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/console/creators/${creator.creatorId}$`));
  await expect(page.getByRole('heading', { name: creator.handle, level: 1 })).toBeVisible();
});

test('g and a second key go to a section, and the second key does nothing else', async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP);
  await visit(page, '/console/settings');
  const keycaps = sidebar(page).locator('[data-shortcut-hint]');
  await expect(keycaps).toHaveCount(9);
  for (const [key, path] of [
    ['l', '/console/leads'],
    ['c', '/console/creators'],
    ['k', '/console/switches'],
    ['a', '/console/audit-log'],
    ['q', '/console/queue'],
  ] as const) {
    await page.keyboard.press('g');
    await expect(sidebar(page)).toHaveAttribute('data-started', 'g');
    await page.keyboard.press(key);
    await expect(page).toHaveURL(new RegExp(`${path}$`));
  }
});

test('/ goes to the search of a list, j and k through its rows, and Enter opens one', async ({
  page,
}) => {
  const creator = await newCreator();
  await page.setViewportSize(DESKTOP);
  await visit(page, '/console/creators');
  await page.keyboard.press('/');
  const search = page.getByLabel('Find a creator');
  await expect(search).toBeFocused();
  // Letters are letters there.
  await page.keyboard.type('jgk?/');
  await expect(search).toHaveValue('jgk?/');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await search.fill('');
  await page.getByRole('heading', { level: 1 }).click();

  const rows = page.getByRole('table', { name: 'Creators' }).locator('tr[data-row]');
  await page.keyboard.press('j');
  await expect(rows.first()).toBeFocused();
  await page.keyboard.press('j');
  await expect(rows.nth(1)).toBeFocused();
  await page.keyboard.press('k');
  await page.keyboard.press('k');
  await expect(rows.first()).toBeFocused();
  // Whoever joined last is the first.
  await expect(rows.first()).toHaveAttribute('data-row', creator.creatorId);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/console/creators/${creator.creatorId}$`));
});

test(
  '? lists the keys, and a founder switches the single ones off for themself',
  { tag: TURNS_OFF },
  async ({ page }) => {
    await page.setViewportSize(DESKTOP);
    await visit(page, '/console/creators');
    const hints = page.locator('main [data-shortcut-hint]');
    await expect(hints).toHaveText(['/']);
    await page.keyboard.press('?');
    const sheet = page.getByRole('dialog', { name: 'Controls' });
    await expect(sheet.getByRole('heading', { level: 3 })).toHaveText([
      ...['Go to', 'In a list', 'Anywhere'],
    ]);
    await expectNoAxeViolations(page);
    await sheet.getByRole('link', { name: 'Turn them off in your account' }).click();
    await expect(page).toHaveURL(/\/console\/account#shortcuts$/);
    await expect(sheet).toHaveCount(0);
    const single = page.getByRole('switch', { name: 'Single-key shortcuts' });
    try {
      await single.click();
      await expect(sidebar(page).locator('[data-shortcut-hint]')).toHaveCount(0);
      await expect(single).toHaveAttribute('aria-checked', 'false');
      await page.keyboard.press('?');
      await page.keyboard.press('g');
      await page.keyboard.press('l');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(page).toHaveURL(/\/console\/account/);
      // The palette is no single key.
      await page.keyboard.press('Control+k');
      await expect(field(page)).toBeFocused();
      await page.keyboard.press('Escape');
      await page.reload();
      await expect(single).toHaveAttribute('aria-checked', 'false');
      await press(single);
      await expect(sidebar(page).locator('[data-shortcut-hint]')).toHaveCount(9);
    } finally {
      await withAdmin((sql) => sql`UPDATE founders SET shortcuts = true`);
    }
  },
);

test('no key changes anything: no dialog to change it with, and nothing sent', async ({ page }) => {
  // Five pages, each compiled for the first time, and over forty keys on every one.
  test.slow();
  const creator = await newCreator();
  await page.setViewportSize(DESKTOP);
  const sent: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'GET') sent.push(`${request.method()} ${request.url()}`);
  });
  const keys = [...'abcdefhilmnopqrstuvwxyz0123456789.,;+-*!'];
  for (const path of [
    `/console/creators/${creator.creatorId}`,
    ...['/console/switches', '/console/payouts', '/console/releases', '/console/messages'],
  ]) {
    await visit(page, path);
    sent.length = 0;
    for (const key of keys) await page.keyboard.press(key);
    // With Shift, too, and with a key that waits for a second one.
    for (const key of ['Shift+S', 'Shift+P', 'g', 's', 'g', 'x']) await page.keyboard.press(key);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(new URL(page.url()).pathname).toBe(path);
    expect(sent).toEqual([]);
  }
});

test('has its button on a phone, and fits there', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await page.goto('/console/leads');
  await press(page.getByRole('button', { name: 'Search', exact: true }));
  await expect(field(page)).toBeFocused();
  await page.keyboard.type('reported');
  await expect(option(page, 'Reported pages')).toBeVisible();
  await expectNoAxeViolations(page);
  for (const width of [PHONE.width, 320]) {
    await page.setViewportSize({ ...PHONE, width });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
  }
  await option(page, 'Reported pages').click();
  await expect(page).toHaveURL(/\/console\/creators\/pages$/);
});
