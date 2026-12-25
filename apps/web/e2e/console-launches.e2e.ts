import { expect, test, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { withAdmin } from './support/db';
import { buildFor, listFor, undoLaunch, wordLaunch } from './support/launch';
import { newOwner } from './support/owner';
import { press } from './support/press';
import { sideways } from './support/sideways';
import { CHANGES_GAMES } from './support/tags';

/**
 * Putting a game on sale (plan 9.5, 14.2, 15 Launch gate): what it needs first, what a founder sets
 * going with it, their passkey, and how the store and the page say it afterwards.
 */
test.describe('a launch', { tag: CHANGES_GAMES }, () => {
  test.describe.configure({ mode: 'default' });
  test.beforeEach(undoLaunch);
  test.afterAll(undoLaunch);

  const card = (page: Page) => page.locator('[data-launch="horror"]');
  const put = (page: Page) => page.getByRole('button', { name: 'Put on sale: Horror game' });
  const onSale = () =>
    withAdmin(async (sql) => {
      const [game] = await sql<{ status: string; hours: number | null }[]>`
        SELECT status, launch_mail_hours AS hours FROM games WHERE slug = 'horror'
      `;
      return { ...game };
    });

  test('goes on sale with a build, a reason and the founder’s passkey', async ({ browser }) => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 1000 },
      locale: 'en-US',
      timezoneId: 'UTC',
    });
    const page = await context.newPage();
    await newOwner(page);
    await page.goto('/console/games');
    await page.getByRole('link', { name: 'Launches' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Launches');
    // What is missing is on the button, and what would go wrong above them all.
    await expect(put(page)).toHaveAttribute('aria-disabled', 'true');
    await expect(put(page)).toHaveAccessibleDescription(/^Publish a build for Windows/);
    await expect(page.getByText('Neither wording of the launch email is approved.')).toBeVisible();
    await expectNoAxeViolations(page);

    await buildFor('windows');
    await wordLaunch();
    await listFor(3);
    await page.reload();
    await expect(page.getByText('Neither wording')).toHaveCount(0);
    await expect(card(page)).toContainText('On its notify-me list3');
    await press(put(page));
    const dialog = page.getByRole('dialog', { name: 'Put Horror game on sale?' });
    await expect(dialog).toContainText('From now on anybody can buy it for $29.99.');
    await expect(dialog).toContainText('3 people asked to hear of it and get one email.');
    await expectNoAxeViolations(page);
    await dialog.getByRole('button', { name: 'Put on sale' }).click();
    await expect(dialog.getByText('Say why, for the audit log.')).toBeVisible();
    expect(await onSale()).toEqual({ status: 'announced', hours: null });

    await dialog.getByLabel('Spread the launch emails over').selectOption('6 hours');
    await dialog.getByLabel('Reason').fill('Everything is ready');
    await dialog.getByRole('button', { name: 'Put on sale' }).click();
    await expect(dialog).toHaveCount(0);
    // The button is gone with it, so the keyboard is on the game.
    await expect(card(page).getByRole('heading', { name: 'Horror game' })).toBeFocused();
    await expect(card(page).getByRole('status').last()).toHaveText('Horror game is on sale.');
    await expect(card(page)).toContainText('0 of 3 (3 to go, about 100 an hour)');
    await expect(put(page)).toHaveCount(0);
    await expectNoAxeViolations(page);
    expect(await onSale()).toEqual({ status: 'on_sale', hours: 6 });

    await page.goto('/console/audit-log?q=game.launch');
    await expect(
      page.getByRole('row').filter({ hasText: 'Everything is ready' }).first(),
    ).toContainText('game:horror');

    // The store sells it, and its list is closed.
    await page.goto('/games/horror');
    await expect(page.getByRole('main')).toContainText('$29.99');
    await expect(page.getByRole('button', { name: 'Notify me' })).toHaveCount(0);
    await context.close();
  });

  test('fits a phone', async ({ browser }) => {
    await buildFor('windows');
    const page = await (
      await browser.newContext({ viewport: { width: 375, height: 812 } })
    ).newPage();
    await newOwner(page);
    await page.goto('/console/games/launches');
    await expect(put(page)).toBeVisible();
    for (const width of [375, 320]) {
      await page.setViewportSize({ width, height: 812 });
      expect(await sideways(page), `${width}px`).toEqual([]);
    }
    await page.context().close();
  });
});
