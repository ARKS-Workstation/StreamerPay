import { expect, test, type Page } from '@playwright/test';

import { HELP_NAMES, HELP_PATH, helpPages, helpPath } from '../lib/help';
import { expectNoAxeViolations } from './support/axe';

/**
 * The help pages (M2.27, plan 14.1, design 7.3) in a browser: the index with its search, each page
 * with its sections beside it (a phone folds them above it), and a way to a person on all of them.
 */

const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1440, height: 1000 };

const title = (page: Page) => page.getByRole('heading', { level: 1 });
const field = (page: Page) => page.getByRole('searchbox', { name: 'Search the help pages' });
const wide = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth);

test('Help lists every page, and each opens from it', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await page.goto('/');
  await page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: 'Help', exact: true })
    .click();
  await page.waitForURL((url) => url.pathname === '/help');
  await expect(title(page)).toHaveText('Help');
  const topics = page.locator('main li a');
  const listed = await topics.evaluateAll((all) =>
    all.map((link) => (link as HTMLAnchorElement).pathname),
  );
  expect(listed).toEqual(HELP_NAMES.map((name) => helpPath(name)));
  await expectNoAxeViolations(page);
  await topics.first().click();
  await expect(title(page)).toHaveText('Downloads and updates');
  await page.getByRole('link', { name: 'All help pages' }).click();
  await expect(title(page)).toHaveText('Help');
});

/** The address a search engine keeps for the page, once. */
const ownAddress = (page: Page) =>
  page
    .locator('link[rel="canonical"]')
    .evaluateAll((links) => links.map((link) => new URL((link as HTMLLinkElement).href).pathname));

test('a search engine may list the index of the help pages', async ({ page }) => {
  await page.goto(HELP_PATH);
  expect(await ownAddress(page)).toEqual([HELP_PATH]);
  await expect(page.locator('meta[name="robots"]')).toHaveCount(0);
});

for (const { name, title: heading, summary, sections } of helpPages()) {
  test(`${helpPath(name)} shows its text, whole and ready to read`, async ({ page }) => {
    await page.setViewportSize(DESKTOP);
    expect((await page.goto(helpPath(name)))?.status()).toBe(200);
    await expect(page).toHaveTitle(`${heading} · Help · StreamerPay`);
    expect(await ownAddress(page)).toEqual([helpPath(name)]);
    await expect(title(page)).toHaveText(heading);
    const article = page.locator('main article');
    await expect(article).toContainText(summary);
    await expect(article.locator('section > h2')).toHaveText(sections.map((s) => s.title));
    expect(await article.innerText()).not.toMatch(/\{\{|\*\*|\[SEARCH\]|undefined|\bnull\b/);
    const person = page.getByRole('complementary', { name: 'Didn’t find it?' });
    await expect(person).toContainText('we aim to answer within 7 days');
    await expect(person.getByRole('link', { name: 'Write to us' })).toBeVisible();
    await expectNoAxeViolations(page);
    await page.setViewportSize(PHONE);
    expect(await wide(page)).toBeLessThanOrEqual(PHONE.width);
  });
}

test('the sections stand beside a page, and above it on a phone', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await page.goto('/help/refunds');
  const beside = page.getByRole('navigation', { name: 'On this page' });
  const link = beside.getByRole('link', { name: 'When the money arrives' });
  await link.click();
  await expect(page).toHaveURL(/#when-the-money-arrives$/);
  await expect(page.getByRole('heading', { name: 'When the money arrives' })).toBeInViewport();
  await expect(link).toHaveAttribute('aria-current', 'location');

  await page.setViewportSize(PHONE);
  await page.goto('/help/refunds');
  await expect(beside).toBeHidden();
  const folded = page.locator('main details');
  await folded.locator('summary').click();
  await folded.getByRole('link', { name: 'Past the limits' }).click();
  await expect(page.getByRole('heading', { name: 'Past the limits' })).toBeInViewport();
});

test('a question is answered with the sections on it, by keyboard', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await page.goto('/help');
  await field(page).focus();
  await page.keyboard.type('Refund after 3 weeks?');
  await page.keyboard.press('Enter');
  await page.waitForURL((url) => url.searchParams.get('q') === 'Refund after 3 weeks?');
  await expect(page).toHaveTitle('“Refund after 3 weeks?” · Help · StreamerPay');
  // What a search finds is no page of its own for a search engine.
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/);
  await expect(field(page)).toHaveValue('Refund after 3 weeks?');
  const finds = page.getByRole('region', { name: /answers? for “Refund after 3 weeks\?”/ });
  await expect(finds.getByRole('listitem').first()).toContainText('Refunds');
  expect(await wide(page)).toBeLessThanOrEqual(PHONE.width);
  await finds.getByRole('link', { name: 'Past the limits' }).click();
  await expect(page).toHaveURL(/\/help\/refunds#past-the-limits$/);
  await expect(page.getByRole('heading', { name: 'Past the limits' })).toBeInViewport();
});

test('the search works without a script', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, viewport: PHONE });
  const page = await context.newPage();
  await page.goto('/help');
  await field(page).fill('steam deck');
  await page.getByRole('button', { name: 'Search' }).click();
  await expect(page.getByRole('heading', { name: '1 answer for “steam deck”' })).toBeVisible();
  await page.getByRole('link', { name: 'Mac, Linux, consoles and phones' }).click();
  await expect(title(page)).toHaveText('System requirements');
  await context.close();
});

test('a search that finds nothing says so, and shows what was typed as text', async ({ page }) => {
  const typed = '<img src=zqx onerror=qwzx()>';
  await page.goto(`/help?${new URLSearchParams({ q: typed }).toString()}`);
  await expect(page.getByRole('heading', { name: `Nothing matches “${typed}”` })).toBeVisible();
  await expect(field(page)).toHaveValue(typed);
  await expect(page.locator('main img')).toHaveCount(0);
  // The topics and a person are still there.
  await expect(page.getByRole('link', { name: 'Refunds', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Write to us' })).toBeVisible();
  // One long word does not make the page wider than a phone.
  await page.setViewportSize(PHONE);
  await page.goto(`/help?q=${'x'.repeat(400)}`);
  expect(await wide(page)).toBeLessThanOrEqual(PHONE.width);
  await expectNoAxeViolations(page);
});

test('what each game needs is the table of its own page', async ({ page }) => {
  const table = page.locator('[data-requirements="windows"]');
  const own: string[] = [];
  for (const slug of ['horror', 'cozy', 'szr']) {
    await page.goto(`/games/${slug}`);
    own.push(await table.innerText());
  }
  await page.goto('/help/system-requirements');
  expect(await table.allInnerTexts()).toEqual(own);
  await page.locator('[data-game-needs="cozy"]').getByRole('link').click();
  await page.waitForURL((url) => url.pathname === '/games/cozy');
});

test('an address that is no help page is a 404', async ({ page }) => {
  for (const path of ['/help/refund', '/help/Refunds', '/help/refunds/more', '/help/__proto__']) {
    expect((await page.goto(path))?.status(), path).toBe(404);
  }
});
