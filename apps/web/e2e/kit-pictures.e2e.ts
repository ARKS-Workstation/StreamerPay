import { readFile } from 'node:fs/promises';

import { expect, test } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { dashboardOf, newCreator } from './support/creator';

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
