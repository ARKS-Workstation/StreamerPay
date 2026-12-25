import { expect, test, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { dashboardOf, newCreator, unlockInvites, type E2eCreator } from './support/creator';
import { withAdmin } from './support/db';
import { press } from './support/press';

/**
 * What a streamer has reached (plan 11.7; design 6.2, 7.2, 8.1): the Unlocks list on Home keeps
 * every milestone with its date, and each new one has one card, once.
 */

const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 375, height: 812 };

/** Writes a stage of the funnel down, as what brings it about does. */
const reach = ({ creatorId }: E2eCreator, event: string, daysAgo = 0) =>
  withAdmin(
    (sql) => sql`
      INSERT INTO funnel_events (subject_id, event, occurred_at, source)
      VALUES (${creatorId}, ${event}, now() - make_interval(days => ${daysAgo}), 'test')
    `,
  );
const card = (page: Page) => page.locator('[data-milestone-card]');
const list = (page: Page) => page.getByRole('region', { name: 'Unlocks' }).getByRole('listitem');

test('a milestone has its card once, on whatever page they are, and stays in the list', async ({
  browser,
}) => {
  const creator = await newCreator();
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await page.goto('/dashboard');
  await expect(list(page)).toHaveCount(1);
  await expect(list(page)).toContainText(`Your code, ${creator.code}`);
  await expect(card(page)).toHaveCount(0);

  await reach(creator, 'creator.link_live', 1);
  await page.goto('/dashboard/tools');
  await expect(card(page)).toContainText('Your link is live.');
  // Said aloud, and nothing takes the keyboard for it.
  await expect(page.getByRole('status').filter({ has: card(page) })).toHaveCount(1);
  expect(await page.evaluate(() => document.activeElement?.tagName)).toBe('BODY');
  await card(page).hover();
  await expectNoAxeViolations(page);
  await expect
    .poll(async () => {
      const [row] = await withAdmin(
        (sql) => sql<{ shown: string[] }[]>`
          SELECT milestones_shown AS shown FROM dashboard_settings
          WHERE creator_id = ${creator.creatorId}
        `,
      );
      return row?.shown;
    })
    .toEqual(['link_live']);
  await page.goto('/dashboard');
  await expect(list(page).first()).toContainText('Your link is live');
  await expect(list(page)).toHaveCount(2);
  await expect(card(page)).toHaveCount(0);
  await page.context().close();
});

test('several at once are one card with their count, which leads to the list', async ({
  browser,
}) => {
  const creator = await newCreator();
  await reach(creator, 'creator.link_live', 2);
  await reach(creator, 'creator.first_sale', 1);
  await unlockInvites(creator);
  const page = await dashboardOf(browser, creator, { viewport: PHONE });
  await page.goto('/dashboard/content');
  await expect(card(page)).toHaveCount(1);
  await expect(card(page)).toContainText('3 at once.');
  await expect(card(page)).toContainText('Your link is live. First sale. Invites unlocked.');
  await card(page).hover();
  await expectNoAxeViolations(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    PHONE.width,
  );
  await card(page).getByRole('link', { name: 'See your unlocks' }).click();
  await expect(page).toHaveURL(/\/dashboard#unlocks$/);
  await expect(card(page)).toHaveCount(0);
  await expect(list(page)).toHaveCount(4);
  await page.context().close();
});

test('it leaves by itself, or when they close it, and the next page has the next one', async ({
  browser,
}) => {
  const creator = await newCreator();
  await unlockInvites(creator);
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await page.goto('/dashboard/tools');
  await expect(card(page)).toContainText('Invites unlocked.');
  await expect(card(page)).toContainText('5% of that sale after sales tax and card fees');
  await expect(card(page).getByRole('link', { name: 'Invite a streamer' })).toHaveAttribute(
    'href',
    '/dashboard/invite',
  );
  // Six seconds, unless somebody points at it.
  await expect(card(page)).toHaveCount(0, { timeout: 15_000 });
  await reach(creator, 'creator.link_live');
  await page.reload();
  await press(card(page).getByRole('button', { name: 'Close' }));
  await expect(card(page)).toHaveCount(0);
  await page.context().close();
});

test('it only fades in where motion is reduced', async ({ browser }) => {
  for (const [reducedMotion, pixels] of [
    ['no-preference', true],
    ['reduce', false],
  ] as const) {
    const creator = await newCreator();
    await reach(creator, 'creator.link_live');
    const page = await dashboardOf(browser, creator, { viewport: DESKTOP, reducedMotion });
    // What moves is gone in under a second, so each animation is written down as it starts.
    await page.addInitScript(() => {
      const started: string[] = [];
      Object.assign(window, { started });
      const animate = Element.prototype.animate;
      Element.prototype.animate = function run(this: Element, ...how) {
        started.push(this.className);
        return animate.apply(this, how);
      };
    });
    await page.goto('/dashboard/tools');
    await expect(card(page)).toBeVisible();
    const started = await page.evaluate(() => (window as unknown as { started: string[] }).started);
    expect(started.some((name) => name.includes('sp-burst-pixel'))).toBe(pixels);
    expect(started.length).toBeGreaterThan(0);
    await page.context().close();
  }
});
