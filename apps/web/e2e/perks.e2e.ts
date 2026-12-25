import { expect, test, type Page } from '@playwright/test';
import { CODE_COOKIE_NAME } from '@sp/domain';

import { expectNoAxeViolations } from './support/axe';
import { dashboardOf, goLive, newCreator, streams } from './support/creator';
import { withAdmin } from './support/db';
import { proves } from './support/perks';
import { sideways } from './support/sideways';

/**
 * The perks of a proven seller (plan 9.11, T45, design 7.2, 7.3): the card on Tools, and their
 * channel under "Live now" on a game's page.
 */

const DESKTOP = { width: 1440, height: 1000 };

const card = (page: Page) => page.getByRole('region', { name: 'Perks' });
const early = (page: Page) => page.getByRole('switch', { name: 'Early builds' });
const slot = (page: Page) => page.getByRole('switch', { name: 'Live now slot on game pages' });
const saved = (creatorId: string) =>
  withAdmin(async (sql) => {
    const [row] = await sql<{ early: boolean; live: boolean }[]>`
      SELECT early_builds AS early, live_now AS live FROM dashboard_settings
      WHERE creator_id = ${creatorId}
    `;
    return row ?? null;
  });

test('open once a streamer sells well, and put their channel on the game they are live with', async ({
  browser,
}) => {
  const maya = await newCreator();
  const page = await dashboardOf(browser, maya, { viewport: DESKTOP });
  await page.goto('/dashboard/tools');
  await expect(card(page)).toContainText(
    'Unlocks once you’ve cleared $100.00 in commission from different buyers.',
  );
  await expect(card(page).getByRole('switch')).toHaveCount(0);

  await withAdmin((sql) => proves(sql, maya.creatorId, { tier: 'limited' }));
  await page.reload();
  await expect(slot(page)).toHaveAttribute('aria-disabled', 'true');
  await expect(slot(page)).toHaveAccessibleDescription(/^Opens once your channel is at full tier/);
  await expectNoAxeViolations(page);

  await withAdmin((sql) => proves(sql, maya.creatorId));
  await page.reload();
  await expect(early(page)).not.toBeChecked();
  await early(page).click();
  await slot(page).focus();
  await page.keyboard.press('Space');
  await expect.poll(() => saved(maya.creatorId)).toEqual({ early: true, live: true });
  await page.reload();
  await expect(early(page)).toBeChecked();
  await expect(slot(page)).toBeChecked();
  await expectNoAxeViolations(page);
  for (const width of [375, 320]) {
    await page.setViewportSize({ width, height: 812 });
    expect(await sideways(page), `${width}px`).toEqual([]);
  }

  // Not before they are live with the game, and then for everybody who opens its page.
  const visitor = await (await browser.newContext({ viewport: DESKTOP })).newPage();
  await visitor.goto('/games/szr');
  const strip = visitor.getByRole('region', { name: 'Live now' });
  const seller = strip.getByRole('link', { name: new RegExp(maya.handle) });
  await expect(seller).toHaveCount(0);
  await goLive(maya);
  await streams(maya, 'szr');
  await visitor.reload();
  await expect(seller).toHaveAccessibleName(`${maya.handle} LIVE on Twitch`);
  await expect(seller).toHaveAttribute('href', `https://www.twitch.tv/${maya.handle}`);
  await expectNoAxeViolations(visitor);
  // Their code is not applied by it (plan 9.11).
  const cookies = await visitor.context().cookies();
  expect(cookies.filter(({ name }) => name === CODE_COOKIE_NAME)).toEqual([]);
  for (const width of [375, 320]) {
    await visitor.setViewportSize({ width, height: 812 });
    expect(await sideways(visitor), `${width}px`).toEqual([]);
  }

  // They switch it off, and the page is without them.
  await page.setViewportSize(DESKTOP);
  await slot(page).click();
  await expect.poll(() => saved(maya.creatorId)).toEqual({ early: true, live: false });
  await visitor.reload();
  await expect(seller).toHaveCount(0);
  await visitor.context().close();
  await page.context().close();
});
