import { readFile } from 'node:fs/promises';

import { expect, test } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { dashboardOf, newCreator } from './support/creator';
import { withAdmin } from './support/db';

/** The pictures in the kit on the Tools page (plan 9.9, T41, T44; design 7.3 "Kit assets"). */
test('shows both pictures of a game, and saves each as a file', async ({ browser }) => {
  const creator = await newCreator();
  const page = await dashboardOf(browser, creator, { viewport: { width: 1440, height: 1000 } });
  await page.goto('/dashboard/tools');
  for (const { part, button, width, height } of [
    { part: 'panel', button: 'Download panel', width: 320, height: 400 },
    { part: 'card', button: 'Download code card', width: 900, height: 240 },
  ]) {
    const row = page.locator(`[data-kit="${part}"]`);
    const picture = row.getByRole('img');
    await picture.scrollIntoViewIfNeeded();
    await expect(picture).toHaveAccessibleName(new RegExp(`with code ${creator.code}\\.`));
    await expect
      .poll(() =>
        picture.evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight]),
      )
      .toEqual([width, height]);
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      row.getByRole('link', { name: button }).click(),
    ]);
    expect(download.suggestedFilename()).toBe(`streamerpay-horror-${part}-${creator.code}.png`);
    const png = await readFile(await download.path());
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([width, height]);
  }
  // A click on the panel leads to the game, with the code and where it came from.
  await expect(page.getByRole('group', { name: 'Link for the Horror game panel' })).toContainText(
    `/games/horror?code=${creator.code}&s=panel`,
  );
  await expectNoAxeViolations(page);
  await page.context().close();
});

test('has other addresses for its pictures once they got the game for free', async ({
  browser,
}) => {
  const creator = await newCreator();
  const page = await dashboardOf(browser, creator, { viewport: { width: 1440, height: 1000 } });
  /** Where the page shows each picture from, and where it saves it from. */
  const addresses = async () => {
    await page.goto('/dashboard/tools');
    const rows = page.locator('[data-kit="panel"], [data-kit="card"]');
    await expect(rows).toHaveCount(2);
    return rows.evaluateAll((all) =>
      all.flatMap((row) => [
        row.querySelector('img')?.getAttribute('src'),
        row.querySelector('a[download]')?.getAttribute('href'),
      ]),
    );
  };
  const bought = await addresses();
  expect(new Set(bought).size).toBe(2);
  await withAdmin(
    (sql) => sql`
      INSERT INTO entitlements (user_id, game_id, kind)
      SELECT ${creator.userId}, id, 'creator' FROM games WHERE slug = 'horror'
    `,
  );
  // Their browser keeps a picture for an hour, by its address, and those do not say that it was free.
  const free = await addresses();
  expect(free.filter((address) => bought.includes(address))).toEqual([]);
  await expect(page.locator('[data-kit="card"]').getByRole('img')).toHaveAccessibleName(
    /I got this game for free/i,
  );
  await page.context().close();
});
