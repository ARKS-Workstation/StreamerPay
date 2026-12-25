import { expect, test, type Browser, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { dashboardOf, newCreator, type E2eCreator } from './support/creator';
import { E2E_PORT, withAdmin } from './support/db';

/** The dashboard's keyboard shortcuts (design 8.2, WCAG 2.1.4). */

const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 375, height: 812 };
const ORIGIN = `http://localhost:${E2E_PORT}`;
/** A dashboard page that shows neither the code nor a link. */
const ELSEWHERE = '/dashboard/dev/private';

const sidebar = (page: Page) => page.locator('aside nav ul');

/** Opens a dashboard page and waits until it hears the keyboard: `g` shows where it leads. */
const visit = async (page: Page, path: string): Promise<void> => {
  await page.goto(path);
  await expect(async () => {
    await page.keyboard.press('g');
    await expect(sidebar(page)).toHaveAttribute('data-started', 'g', { timeout: 500 });
  }).toPass();
  await expect(sidebar(page)).not.toHaveAttribute('data-started');
};

const open = async (
  browser: Browser,
  path = '/dashboard',
): Promise<{ page: Page; creator: E2eCreator }> => {
  const creator = await newCreator();
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await visit(page, path);
  return { page, creator };
};

const EMPTY = 'nothing copied yet';
const copied = (page: Page) => page.evaluate(() => navigator.clipboard.readText());
const forget = (page: Page) => page.evaluate((text) => navigator.clipboard.writeText(text), EMPTY);
const link = (slug: string, code: string) => `${ORIGIN}/games/${slug}?code=${code}`;
const controls = (page: Page) => page.getByRole('dialog', { name: 'Controls' });
const toasts = (page: Page) => page.locator('.sp-toast[data-state="open"]');
const tagField = (page: Page) => page.getByRole('textbox', { name: 'Tag', exact: true });
const keycaps = (page: Page) => page.locator('main [data-shortcut-hint]');

test('c and 1 to 3 press the page’s own copy buttons', async ({ browser }) => {
  const { page, creator } = await open(browser);
  const { code } = creator;
  await page.keyboard.press('c');
  await expect(page.getByRole('button', { name: `Copied code ${code}` })).toBeVisible();
  expect(await copied(page)).toBe(code);

  for (const [key, slug, title] of [
    ['1', 'horror', 'Horror game'],
    ['2', 'cozy', 'Cozy platformer'],
    ['3', 'szr', 'SZR racing'],
  ] as const) {
    await page.keyboard.press(key);
    await expect(page.getByRole('button', { name: `Copied Link for ${title}` })).toBeVisible();
    expect(await copied(page)).toBe(link(slug, code));
  }

  // There is no fourth game, and capitals are the same keys.
  await forget(page);
  await page.keyboard.press('4');
  expect(await copied(page)).toBe(EMPTY);
  await page.keyboard.press('C');
  await expect.poll(() => copied(page)).toBe(code);
  await expect(toasts(page)).toHaveCount(0);
  await page.context().close();
});

test('on a page that shows neither, they copy all the same and a toast says so', async ({
  browser,
}) => {
  const { page, creator } = await open(browser, ELSEWHERE);
  await page.keyboard.press('c');
  await expect(toasts(page)).toHaveText([`Copied your code, ${creator.code}.`]);
  expect(await copied(page)).toBe(creator.code);
  await page.keyboard.press('2');
  await expect(toasts(page).last()).toHaveText('Copied your Cozy platformer link.');
  expect(await copied(page)).toBe(link('cozy', creator.code));
  await page.context().close();
});

test('t puts the keyboard in the tag field, from any page, and types nothing', async ({
  browser,
}) => {
  const { page } = await open(browser);
  await page.keyboard.press('t');
  await expect(tagField(page)).toBeFocused();
  await expect(tagField(page)).toHaveValue('');

  await visit(page, ELSEWHERE);
  await page.keyboard.press('t');
  await expect(page).toHaveURL(`${ORIGIN}/dashboard#tagged-link`);
  await expect(tagField(page)).toBeFocused();
  await expect(tagField(page)).toHaveValue('');
  await page.keyboard.type('ep-12');
  await expect(tagField(page)).toHaveValue('ep-12');
  await page.context().close();
});

test('g and a second key go to a section, and the second key does nothing else', async ({
  browser,
}) => {
  const { page, creator } = await open(browser);
  const goKeys = sidebar(page).locator('[data-shortcut-hint]');
  await expect(goKeys).toHaveCount(6);
  await forget(page);

  // Pressing g shows where the next key leads, for as long as it waits.
  await expect(goKeys.first().locator('..')).toHaveCSS('opacity', '0');
  await page.keyboard.press('g');
  await expect(goKeys.first().locator('..')).toHaveCSS('opacity', '1');
  await expect(sidebar(page)).not.toHaveAttribute('data-started');

  for (const [key, path] of [
    ['m', '/dashboard/money'],
    ['c', '/dashboard/content'],
    ['t', '/dashboard/tools'],
    ['i', '/dashboard/invite'],
    ['s', '/dashboard/settings'],
    ['h', '/dashboard'],
  ] as const) {
    await page.keyboard.press('g');
    await page.keyboard.press(key);
    await expect(page, `g ${key}`).toHaveURL(`${ORIGIN}${path}`);
  }
  // c copied nothing, s left streamer-safe off, and t did not open the maker.
  expect(await copied(page)).toBe(EMPTY);
  await expect(page.locator('[data-streamer-safe-line]')).toHaveCount(0);
  const saved = await withAdmin(
    (sql) =>
      sql`SELECT streamer_safe FROM dashboard_settings WHERE creator_id = ${creator.creatorId}`,
  );
  // Home may have noted by now which milestone's card they saw.
  expect(saved.filter(({ streamer_safe: safe }) => safe === true)).toEqual([]);

  // A key that leads nowhere ends the sequence, and does nothing either.
  await page.keyboard.press('g');
  await page.keyboard.press('1');
  expect(await copied(page)).toBe(EMPTY);
  await page.keyboard.press('1');
  await expect.poll(() => copied(page)).toBe(link('horror', creator.code));

  // After a second the sequence is over: c copies the code again, and goes nowhere.
  await page.keyboard.press('g');
  await page.waitForTimeout(1100);
  await page.keyboard.press('c');
  await expect.poll(() => copied(page)).toBe(creator.code);
  await expect(page).toHaveURL(`${ORIGIN}/dashboard`);
  await page.context().close();
});

test('nothing fires while typing, with Ctrl, Alt or Meta, or with a dialog open', async ({
  browser,
}) => {
  const { page } = await open(browser);
  await forget(page);
  await tagField(page).focus();
  await page.keyboard.type('gc1st?');
  await expect(tagField(page)).toHaveValue('gc1st?');
  await expect(controls(page)).toHaveCount(0);
  await expect(page.locator('[data-streamer-safe-line]')).toHaveCount(0);

  await page.getByRole('heading', { name: 'Home' }).click();
  for (const held of ['Control', 'Alt', 'Meta']) await page.keyboard.press(`${held}+1`);
  // A sequence does not outlast a move to a field.
  await page.keyboard.press('g');
  await tagField(page).focus();
  await page.keyboard.press('m');
  await expect(tagField(page)).toHaveValue('gc1st?m');
  await expect(page).toHaveURL(`${ORIGIN}/dashboard`);

  await page.getByRole('heading', { name: 'Home' }).click();
  await page.keyboard.press('?');
  await expect(controls(page)).toBeVisible();
  for (const key of ['c', '1', 't', 's', 'g', 'm']) await page.keyboard.press(key);
  await expect(controls(page)).toBeVisible();
  await expect(page.locator('[data-streamer-safe-line]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(controls(page)).toHaveCount(0);
  expect(await copied(page)).toBe(EMPTY);
  await expect(page).toHaveURL(`${ORIGIN}/dashboard`);
  await page.context().close();
});

test('? lists every key, and closing the list goes back to where the keyboard was', async ({
  browser,
}) => {
  const { page } = await open(browser);
  const money = page.locator('aside').getByRole('link', { name: 'Money' });
  await money.focus();
  await page.keyboard.press('?');
  await expect(controls(page)).toBeVisible();
  await expect(controls(page).locator('dl > div')).toHaveCount(14);
  await expect(controls(page)).toContainText('Horror game link');
  await expectNoAxeViolations(page);
  await page.keyboard.press('Escape');
  await expect(controls(page)).toHaveCount(0);
  await expect(money).toBeFocused();

  const button = page.getByRole('button', { name: 'Keyboard shortcuts' });
  await button.click();
  await expect(controls(page)).toBeVisible();
  await controls(page).getByRole('button', { name: 'Close' }).click();
  await expect(controls(page)).toHaveCount(0);
  await expect(button).toBeFocused();
  await page.context().close();
});

test('keycaps stand next to their controls on large screens only', async ({ browser }) => {
  const { page } = await open(browser);
  await expect(keycaps(page)).toHaveText(['c', '1', '2', '3', 't']);
  for (const at of [0, 1, 2, 3, 4]) await expect(keycaps(page).nth(at)).toBeVisible();
  // The keys hang in the margin: the links are as wide as the row without one.
  const right = async (name: string) => {
    const box = await page.getByRole('button', { name }).boundingBox();
    return box ? box.x + box.width : 0;
  };
  expect(await right('Copy Link for Horror game')).toBe(await right('Copy Link to your page'));

  await page.setViewportSize(PHONE);
  for (const at of [0, 1, 2, 3, 4]) await expect(keycaps(page).nth(at)).toBeHidden();
  await expect(page.getByRole('button', { name: 'Keyboard shortcuts' })).toBeHidden();
  await page.context().close();
});

test('switched off in Settings, no key does anything and no keycap shows', async ({ browser }) => {
  const { page, creator } = await open(browser, '/dashboard/settings');
  const choice = page.getByRole('switch', { name: 'Keyboard shortcuts' });
  await expect(choice).toBeChecked();
  await choice.click();
  await expect(choice).not.toBeChecked();
  await expect(page.getByText('Off: no key does anything on its own.')).toBeVisible();
  await expect(page.locator('kbd, [aria-keyshortcuts]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Keyboard shortcuts' })).toHaveCount(0);

  await page.locator('aside').getByRole('link', { name: 'Home' }).click();
  await expect(page).toHaveURL(`${ORIGIN}/dashboard`);
  await expect(tagField(page)).toBeVisible();
  await expect(page.locator('kbd, [aria-keyshortcuts]')).toHaveCount(0);
  await forget(page);
  for (const key of ['c', '1', 't', 's', '?', 'g', 'm']) await page.keyboard.press(key);
  expect(await copied(page)).toBe(EMPTY);
  await expect(controls(page)).toHaveCount(0);
  await expect(page).toHaveURL(`${ORIGIN}/dashboard`);
  await expect(page.locator('[data-streamer-safe-line]')).toHaveCount(0);

  // Still off after a reload; on again, the keys are back.
  await page.goto('/dashboard/settings');
  await expect(choice).not.toBeChecked();
  await choice.click();
  await expect(page.getByRole('button', { name: 'Keyboard shortcuts' })).toBeVisible();
  await page.keyboard.press('c');
  await expect.poll(() => copied(page)).toBe(creator.code);
  await page.context().close();
});

test('a change that cannot be saved goes back, and says so', async ({ browser }) => {
  const { page } = await open(browser, '/dashboard/settings');
  await page.route('**/dashboard/settings/save', (route) => route.abort());
  const choice = page.getByRole('switch', { name: 'Keyboard shortcuts' });
  await choice.click();
  await expect(toasts(page)).toContainText('We didn’t save that.');
  await expect(choice).toBeChecked();
  await page.keyboard.press('?');
  await expect(controls(page)).toBeVisible();
  await page.context().close();
});
