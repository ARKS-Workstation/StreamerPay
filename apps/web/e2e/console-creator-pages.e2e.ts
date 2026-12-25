import { expect, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { dashboardOf, newCreator, publish, type E2eCreator } from './support/creator';
import { e2eState, withAdmin } from './support/db';
import { founderTest as test } from './support/fixtures';
import { press } from './support/press';

/**
 * Taking a creator's page, its picture or a video on it down after a report, and putting it back
 * (Creator Terms 24.5, plan 9.9, 14.2): what the founder does, and what everyone else then sees.
 */

const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 375, height: 812 };

/** A creator with a channel picture and one video. */
async function reported(): Promise<E2eCreator> {
  const creator = await newCreator();
  await withAdmin(
    (sql) => sql`
      UPDATE channels SET avatar_url = ${`${e2eState().assetsOrigin}/creators/maya.png`}
      WHERE creator_id = ${creator.creatorId}
    `,
  );
  await publish(creator, [
    { id: `${creator.handle}_1`, title: 'First night', game: 'horror', day: '2026-01-05' },
  ]);
  return creator;
}

const region = (page: Page, { handle }: E2eCreator) =>
  page.locator(`[data-reported-page="${handle}"]`);
const part = (page: Page, creator: E2eCreator, name: 'page' | 'picture' | 'video') =>
  region(page, creator).locator(`[data-page-part="${name}"]`);

/** Takes one part down, or puts it back, for this reason. */
async function change(page: Page, creator: E2eCreator, button: string, reason: string) {
  const verb = button.split(':')[0] ?? '';
  await press(region(page, creator).getByRole('button', { name: button }));
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Reason')).toBeFocused();
  await dialog.getByLabel('Reason').fill(reason);
  await dialog.getByRole('button', { name: verb, exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

test('takes a picture, a video and the whole page down, and puts the page back (24.5)', async ({
  page,
  browser,
  baseURL,
}) => {
  const creator = await reported();
  const { handle, code, email } = creator;
  const visitor = await (await browser.newContext()).newPage();
  const opens = async () => (await visitor.goto(`/c/${handle}`))?.status();
  expect(await opens()).toBe(200);
  await expect(visitor.locator('main [data-avatar]')).toHaveAttribute('data-avatar', 'image');
  await expect(visitor.locator('[data-video]')).toHaveCount(1);

  // From the Creators section, by the address in the report.
  await page.setViewportSize(DESKTOP);
  await page.goto('/console/creators');
  await page.getByRole('link', { name: 'Reported pages' }).click();
  await expect(page.getByRole('heading', { name: 'Reported pages', level: 1 })).toBeVisible();
  await page.getByLabel('Page', { exact: true }).fill(`${baseURL}/c/${handle}?s=panel`);
  await page.keyboard.press('Enter');
  const found = region(page, creator);
  await expect(found.getByRole('heading', { name: handle })).toBeVisible();
  await expect(found).toContainText('Open');
  await expect(found.getByRole('link', { name: email })).toHaveAttribute('href', `mailto:${email}`);
  await expect(found.getByRole('listitem')).toHaveCount(3);

  // The picture, with the reason the creator will read. Without one nothing happens.
  await press(found.getByRole('button', { name: 'Take down: The picture' }));
  const dialog = page.getByRole('dialog', { name: `Take down ${handle}’s picture?` });
  await expect(dialog).toContainText('The creator reads this on their dashboard.');
  await expectNoAxeViolations(page);
  await dialog.getByRole('button', { name: 'Take down' }).click();
  await expect(dialog).toContainText('Say why, for the audit log.');
  await dialog.getByLabel('Reason').fill('It is a photo\nof somebody else.');
  await dialog.getByRole('button', { name: 'Take down' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(part(page, creator, 'picture')).toContainText('Taken down');
  await expect(part(page, creator, 'picture')).toContainText('It is a photo of somebody else.');
  await expect(found.getByRole('button', { name: 'Put back: The picture' })).toBeFocused();
  expect(await opens()).toBe(200);
  await expect(visitor.locator('main [data-avatar]')).toHaveAttribute('data-avatar', 'letter');
  expect((await visitor.request.get(`/c/${handle}/avatar`)).status()).toBe(404);

  await change(page, creator, 'Take down: First night', 'The music is not theirs.');
  expect(await opens()).toBe(200);
  await expect(visitor.locator('[data-video]')).toHaveCount(0);

  // The whole page. Their code works on, in every other link.
  await change(page, creator, 'Take down: The whole page', 'It uses another streamer’s name.');
  await expect(found).toContainText('Not open');
  await expect(found.getByRole('link', { name: `/c/${handle}` })).toHaveCount(0);
  expect(await opens()).toBe(404);
  for (const picture of ['avatar', 'preview']) {
    expect((await visitor.request.get(`/c/${handle}/${picture}`)).status()).toBe(404);
  }
  await visitor.goto(`/games/horror?code=${code}`);
  await expect(visitor.locator('[data-price-block]')).toContainText(`Code ${code} · 10% off`);
  await expectNoAxeViolations(page);

  // Everything that is down, with who did it and why.
  const row = page
    .getByRole('table', { name: 'Taken down' })
    .getByRole('row')
    .filter({ hasText: `/c/${handle}` });
  await expect(row).toHaveCount(3);
  await expect(row.first()).toContainText('The whole page');
  await expect(row.first()).toContainText('It uses another streamer’s name.');
  await expect(row.first()).toContainText('owner@example.test');

  // The creator reads what happened where the page's link was (28).
  const dashboard = await dashboardOf(browser, creator);
  await dashboard.goto('/dashboard');
  const mine = dashboard.locator('[data-page-link]');
  await expect(mine).toContainText('We took your page down on');
  await expect(mine).toContainText('The reason: It uses another streamer’s name.');
  await expect(mine).toContainText('We took your picture off your page on');
  await expect(mine).toContainText('We took the video “First night” off your page on');
  await expect(mine.getByRole('button')).toHaveCount(0);
  await expect(mine.getByRole('link')).toHaveAttribute('href', /^mailto:/);
  await expectNoAxeViolations(dashboard);

  // Put back, it is open again, without what is still down.
  await change(page, creator, 'Put back: The whole page', 'They are the same person.');
  await expect(found).not.toContainText('Not open');
  await expect(row).toHaveCount(2);
  expect(await opens()).toBe(200);
  await expect(visitor.locator('main [data-avatar]')).toHaveAttribute('data-avatar', 'letter');
  await dashboard.reload();
  await expect(mine).not.toContainText('We took your page down');
  await expect(mine.getByRole('button')).toHaveCount(1);

  await page.goto(`/console/audit-log?q=creator_page:${handle}`);
  const log = page.getByRole('row').filter({ hasText: `creator_page:${handle}` });
  await expect(log).toHaveCount(4);
  await expect(log.first()).toContainText('creator_page.put_back');
  await expect(log.first()).toContainText('They are the same person.');
  await visitor.context().close();
  await dashboard.context().close();
});

test('keeps the note to the creator off their stream (8.1)', async ({ browser, page }) => {
  const creator = await reported();
  await page.goto(`/console/creators/pages?page=${creator.handle}`);
  await change(page, creator, 'Take down: The picture', 'It is a photo of somebody else.');
  const dashboard = await dashboardOf(browser, creator);
  await dashboard.goto('/dashboard');
  const note = dashboard.locator('[data-page-notice]');
  await expect(note).toContainText('It is a photo of somebody else.');
  const saved = dashboard.waitForResponse('**/dashboard/settings/save');
  await press(dashboard.getByRole('button', { name: 'Streamer-safe' }));
  await expect(note).toHaveText(
    'There’s a note from us about your page. Turn off streamer-safe mode to read it.',
  );
  // The mode is on at once and saved behind that; from then on the server keeps the words back.
  await saved;
  await dashboard.reload();
  await expect(note).toHaveAttribute('data-page-notice', 'hidden');
  expect(await dashboard.content()).not.toContain('somebody else');
  await expectNoAxeViolations(dashboard);
  await dashboard.context().close();
});

test('says when nobody has such a page, and why one is not open', async ({ page }) => {
  await page.goto('/console/creators/pages');
  const field = page.getByLabel('Page', { exact: true });
  for (const wrong of [
    'nobody_has_this',
    'https://streamerpay.example/games/horror',
    'two words',
  ]) {
    await field.fill(wrong);
    await page.keyboard.press('Enter');
    await expect(field).toHaveAccessibleDescription(/No creator has this page\./);
    await expect(field).toHaveValue(wrong);
  }
  await field.fill('/c/sam');
  await page.keyboard.press('Enter');
  const sam = page.locator('[data-reported-page="sam"]');
  await expect(sam).toContainText('Not open');
  await expect(sam).toContainText('The account is suspended.');
});

test('fits a phone, in both themes, and works from the keyboard', async ({ page }) => {
  const creator = await reported();
  await page.setViewportSize(PHONE);
  for (const theme of ['dark', 'light']) {
    await page
      .context()
      .addCookies([{ name: 'sp_theme', value: theme, domain: 'localhost', path: '/' }]);
    await page.goto(`/console/creators/pages?page=${creator.handle}`);
    await expectNoAxeViolations(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      PHONE.width,
    );
  }
  const open = region(page, creator).getByRole('button', { name: 'Take down: First night' });
  await open.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Take down this video?' });
  await expect(dialog.getByLabel('Reason')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(open).toBeFocused();
});
