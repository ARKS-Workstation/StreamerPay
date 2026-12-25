import { expect, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { withAdmin } from './support/db';
import { founderTest as test } from './support/fixtures';
import { MOCK_GAME } from './support/mock-twitch';

/**
 * The console's games (plan 10.1, 14.2): a founder looks a game up on IGDB and Twitch, sees what
 * its IDs stand for, and saves them with a reason; what is wrong shows on its field.
 */

// One after another: they all set the same three games.
test.describe.configure({ mode: 'default' });

const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1440, height: 900 };

test.beforeEach(async ({ page }) => {
  await withAdmin(
    (sql) => sql`
      UPDATE games SET igdb_id = CASE slug WHEN 'cozy' THEN 88120 END,
                       twitch_category_id = NULL, stream_names = '{}', last_chapter = NULL
    `,
  );
  await page.setViewportSize(DESKTOP);
});

const cardOf = (page: Page, slug: string) => page.locator(`[data-game="${slug}"]`);

test('looks a game up, says what its IDs stand for, and saves them with a reason', async ({
  page,
}) => {
  await page.goto('/console/games');
  const card = cardOf(page, 'horror');
  await expect(card.getByText('Not found yet')).toBeVisible();
  await card.getByRole('button', { name: 'Edit Horror game' }).click();
  // The lookup starts from the working title, which IGDB has never heard of.
  const search = card.getByLabel('Look it up on IGDB and Twitch');
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('Horror game');
  await page.keyboard.press('Enter');
  await expect(card.getByRole('status')).toHaveText(
    'Neither IGDB nor Twitch has a game called “Horror game”.',
  );
  await search.fill('night shift');
  await card.getByRole('button', { name: 'Look up' }).click();
  await expect(card.getByRole('status')).toHaveText('2 games found.');
  const found = card.getByRole('list', { name: 'Games found' }).getByRole('listitem');
  await expect(found.first()).toContainText(`${MOCK_GAME.name} (2027)`);
  await expect(found.first()).toContainText('Sample Studio · IGDB ID 301204');
  await expect(found.last()).toContainText('No Twitch category yet');
  await expectNoAxeViolations(page);
  await found.first().getByRole('button', { name: 'Use this' }).click();
  await expect(card.getByLabel('IGDB ID')).toBeFocused();
  await expect(card.getByLabel('IGDB ID')).toHaveValue('301204');
  await expect(card.getByLabel('Twitch category ID')).toHaveValue(MOCK_GAME.categoryId);
  await card.getByLabel('Names in titles').fill('Night Shift Dubai\nNSD');
  await card.getByLabel('Last chapter').fill('ch9');

  await card.getByRole('button', { name: 'Save' }).click();
  const dialog = page.getByRole('dialog', { name: 'Change how Horror game is found?' });
  await expect(dialog).toContainText(
    'From now on, a stream counts as Horror game when it is in the Twitch category “Night Shift: Dubai” or has “Night Shift Dubai” or “NSD” in its title. A series of it is over once a streamer has reached “ch9” on stream. Its IGDB entry is “Night Shift: Dubai (2027)”.',
  );
  await expectNoAxeViolations(page);
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.getByText('Say why, for the audit log.')).toBeVisible();
  await dialog.getByLabel('Reason').fill('The name is final');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(card.getByText('Found by category')).toBeVisible();
  await expect(card).toContainText('301204');
  await expect(card).toContainText(MOCK_GAME.categoryId);
  await expect(card).toContainText('“Night Shift Dubai”, “NSD”');
  await expect(card).toContainText('ch9');
  await expect(card.getByRole('button', { name: 'Edit Horror game' })).toBeFocused();

  await page.goto('/console/audit-log?q=game:horror');
  await expect(
    page.getByRole('row').filter({ hasText: 'game.set_detection' }).first(),
  ).toContainText('The name is final');
});

test('shows what is wrong on its field, and changes nothing until it is saved', async ({
  page,
}) => {
  await page.goto('/console/games');
  const card = cardOf(page, 'szr');
  await card.getByRole('button', { name: 'Edit SZR racing' }).click();
  const igdb = card.getByLabel('IGDB ID');
  const category = card.getByLabel('Twitch category ID');
  const save = card.getByRole('button', { name: 'Save' });

  await save.click();
  await expect(card.getByRole('alert')).toHaveText('Nothing has changed.');
  for (const [field, typed, message] of [
    [igdb, 'szr', 'An IGDB ID is a number, like 119133.'],
    [igdb, '88120', 'Cozy platformer has this IGDB ID.'],
    [igdb, '5', 'IGDB has no game with this ID.'],
    [category, '5', 'Twitch has no category with this ID.'],
    [card.getByLabel('Names in titles'), '!', '“!” is too short to look for.'],
    [card.getByLabel('Last chapter'), 'the end', 'A chapter ID is up to 64 letters'],
  ] as const) {
    await field.fill(typed);
    await save.click();
    await expect(card.getByText(message)).toBeVisible();
    await expect(field).toHaveAttribute('aria-invalid', 'true');
    await expect(field).toBeFocused();
    await expect(field).toHaveValue(typed);
    await field.fill('');
  }
  await expectNoAxeViolations(page);

  // A category of something else is easily typed: its name gives it away, and Cancel is free.
  await category.fill('509658');
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('is in the Twitch category “Just Chatting”');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await card.getByRole('button', { name: 'Cancel' }).click();
  await expect(card.getByRole('button', { name: 'Edit SZR racing' })).toBeFocused();
  await page.reload();
  await expect(card.getByText('Not found yet')).toBeVisible();
});

test('fits a phone while a game is being edited', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await page.goto('/console/games');
  const card = cardOf(page, 'horror');
  await expectNoAxeViolations(page);
  await card.getByRole('button', { name: 'Edit Horror game' }).click();
  await card.getByLabel('Look it up on IGDB and Twitch').fill('night shift');
  await page.keyboard.press('Enter');
  await expect(card.getByRole('listitem')).toHaveCount(2);
  await expectNoAxeViolations(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await card.getByRole('button', { name: 'Use this: Night Shift', exact: true }).click();
  await expect(card.getByLabel('Twitch category ID')).toHaveValue('');
});
