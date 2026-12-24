import { expect, test, type Page } from '@playwright/test';

import { LEGAL_NAMES, LEGAL_PLACES } from '../lib/legal';
import { parseLegalDocument } from '../lib/legal-document';
import { expectNoAxeViolations } from './support/axe';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The legal and company texts (M1a.28, plan 9.1 and 17.2, design 7.3): each at its own address,
 * marked DRAFT with its version, with the questions for the lawyer left out, the company's facts
 * filled in or marked as a blank, and its sections beside it (a phone folds them above it).
 */

const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1440, height: 1000 };

const source = (name: string) =>
  readFileSync(
    fileURLToPath(new URL(`../../../content/legal/${name}.md`, import.meta.url)),
    'utf8',
  );

const contents = (page: Page) => page.getByRole('navigation', { name: 'On this page' });

for (const name of LEGAL_NAMES) {
  const { path, title } = LEGAL_PLACES[name];
  test(`${path} shows its text as a draft, with nothing meant for the lawyer`, async ({ page }) => {
    const document = parseLegalDocument(name, source(name));
    await page.setViewportSize(DESKTOP);
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(title);
    await expect(page.getByText(`Version ${document.version}`)).toBeVisible();
    const draft = page.locator('[data-draft]');
    await expect(draft).toContainText('DRAFT.');
    // It is true of the text itself, so it cannot be closed.
    await expect(draft.getByRole('button')).toHaveCount(0);
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/);
    await expect(page.locator('main h2')).toHaveCount(document.sections.length);
    const text = await page.locator('main article').innerText();
    expect(text).not.toMatch(/\[LAWYER\]|\[OWNERS\]|\{\{|\*\*/);
    expect(document.notes.filter((note) => text.includes(note.text))).toEqual([]);
    await expectNoAxeViolations(page);
    // On a phone nothing is wider than the screen: wide tables stack their rows.
    await page.setViewportSize(PHONE);
    expect(
      await page.evaluate(() => window.document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(375);
  });
}

test('the footer leads to each text, and /terms lists them', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await page.goto('/');
  const footer = page.getByRole('navigation', { name: 'Footer' });
  for (const [label, path] of [
    ['Privacy', '/privacy'],
    ['About', '/about'],
    ['Contact', '/contact'],
    ['Terms', '/terms'],
  ] as const) {
    await footer.getByRole('link', { name: label, exact: true }).click();
    await page.waitForURL((url) => url.pathname === path);
  }
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Terms and policies');
  await expectNoAxeViolations(page);
  await page.getByRole('link', { name: 'Creator Terms' }).click();
  await page.waitForURL((url) => url.pathname === '/terms/creator');
});

test('About gives the company’s facts, and marks the ones nobody has given yet', async ({
  page,
}) => {
  await page.goto('/about');
  const facts = page.getByRole('table');
  await expect(facts).toContainText('StreamerPay Games AB');
  await expect(facts).toContainText('Exempelgatan 1, 111 22 Stockholm, Sweden');
  await expect(facts.locator('mark')).toHaveText(['[registration number]', '[VAT or tax number]']);
  await expect(facts.getByRole('link')).toHaveAttribute('href', 'mailto:hello@streamerpay.example');
});

test('the sections stay beside a long text, and mark the one being read', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await page.goto('/terms/creator');
  const nav = contents(page);
  await expect(nav).toBeVisible();
  await expect(page.locator('main details')).toBeHidden();
  const section = nav.getByRole('link', { name: 'When a sale clears' });
  await section.click();
  await expect(page).toHaveURL(/\/terms\/creator#s\d+$/);
  await expect(section).toHaveAttribute('aria-current', 'location');
  await expect(nav.locator('[aria-current]')).toHaveCount(1);
  // Far down the text it is still there, and it has followed the reader to the right entry.
  await page
    .getByRole('heading', { name: /The main figures in one place/ })
    .scrollIntoViewIfNeeded();
  const last = nav.locator('[aria-current]');
  await expect(last).toContainText('Schedule');
  await expect(last).toBeInViewport();
});

test('a phone folds the sections above the text, and a reference leads to its clause', async ({
  page,
}) => {
  await page.setViewportSize(PHONE);
  await page.goto('/privacy');
  await expect(contents(page)).toBeHidden();
  const folded = page.locator('main details');
  await expect(folded.getByRole('link').first()).toBeHidden();
  await folded.locator('summary').click();
  await folded.getByRole('link').nth(4).click();
  await expect(page.locator('main h2').nth(4)).toBeInViewport();

  // The first reference to a clause of this text.
  const reference = page.locator('main article a[href^="#c"]').first();
  const target = (await reference.getAttribute('href')) ?? '';
  await reference.click();
  await expect(page.locator(target)).toBeInViewport();
});
