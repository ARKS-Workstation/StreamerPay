import { expect, test, type Browser, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { dashboardOf, newCreator, type E2eCreator } from './support/creator';
import { withAdmin } from './support/db';
import { press } from './support/press';

/**
 * The in-game badge on the Tools page (plan 9.6, P15; design 7.2, 8.4): what a streamer changes there
 * is shown at once, and is what the badge API then gives their games.
 */

const open = async (
  browser: Browser,
  options: Parameters<typeof dashboardOf>[2] = {},
): Promise<{ page: Page; creator: E2eCreator; card: ReturnType<Page['locator']> }> => {
  const creator = await newCreator();
  const page = await dashboardOf(browser, creator, {
    viewport: { width: 1440, height: 1000 },
    ...options,
  });
  await page.goto('/dashboard/tools');
  return { page, creator, card: page.locator('[data-badge-card]') };
};
const saved = (creator: E2eCreator) =>
  withAdmin(async (sql) => {
    const [row] = await sql<Record<string, unknown>[]>`
      SELECT enabled, corner, size, opacity, sale_flash FROM badge_settings
      WHERE creator_id = ${creator.creatorId}
    `;
    return row ? { ...row } : null;
  });

test('shows the badge as it will be, and saves each change', async ({ browser }) => {
  const { page, card, creator } = await open(browser);
  const badge = card.locator('[data-part="badge"]');
  const site = new URL(page.url()).host;
  await expect(badge).toHaveText(`Code${creator.code}${site}AFFILIATE`);
  await expect(card).toContainText('Each game picks the corner where its own screen has room.');

  await press(card.getByRole('radio', { name: 'Bottom right' }));
  await card.getByRole('radio', { name: 'Large' }).check({ force: true });
  await card.getByRole('radio', { name: '80%' }).check({ force: true });
  await expect(badge).toHaveAttribute('data-size', 'L');
  await expect(badge).toHaveAttribute('data-opacity', '80');
  await expect
    .poll(() => saved(creator))
    .toEqual({ enabled: true, corner: 'bottom_right', size: 'L', opacity: 80, sale_flash: false });
  await expectNoAxeViolations(page);

  await page.reload();
  await expect(card.getByRole('radio', { name: 'Bottom right' })).toBeChecked();
  await press(card.getByRole('button', { name: 'Let each game pick' }));
  await expect(card.getByRole('radio', { name: 'Bottom right' })).not.toBeChecked();
  await expect.poll(() => saved(creator)).toMatchObject({ corner: null, size: 'L' });

  await card.getByRole('switch', { name: 'Show the badge' }).click();
  await expect(badge).toHaveCount(0);
  await expect(card).toContainText('No game shows it while it’s off.');
  await expect.poll(() => saved(creator)).toMatchObject({ enabled: false });
  await page.context().close();
});

test('goes from corner to corner with the arrow keys', async ({ browser }) => {
  const { page, card, creator } = await open(browser);
  const corner = (name: string) => card.getByRole('radio', { name });
  await press(corner('Top left'));
  await page.keyboard.press('ArrowDown');
  await expect(corner('Bottom left')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(corner('Bottom right')).toBeChecked();
  await expect.poll(() => saved(creator)).toMatchObject({ corner: 'bottom_right' });
  await page.context().close();
});

test('shows once what a sale does when they switch that on, and not with less motion', async ({
  browser,
}) => {
  for (const reducedMotion of ['no-preference', 'reduce'] as const) {
    const { page, card, creator } = await open(browser, { reducedMotion });
    const badge = card.locator('[data-part="badge"]');
    await badge.evaluate((element) => {
      const seen: boolean[] = [];
      Object.assign(window, { seen });
      new MutationObserver(() => seen.push('lit' in (element as HTMLElement).dataset)).observe(
        element,
        { attributes: true, attributeFilter: ['data-lit'] },
      );
    });
    const flash = card.getByRole('switch', { name: 'Flash on a sale' });
    await expect(flash).not.toBeChecked();
    await press(flash);
    await expect.poll(() => saved(creator)).toMatchObject({ sale_flash: true });
    const seen = () => page.evaluate(() => (window as unknown as { seen: boolean[] }).seen);
    if (reducedMotion === 'reduce') expect(await seen()).toEqual([]);
    else await expect.poll(seen).toEqual([true, false]);
    await page.context().close();
  }
});

test('has each choice on one line, as wide as the other, on any screen', async ({ browser }) => {
  const { page, card } = await open(browser);
  for (const width of [320, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const widths = [];
    for (const name of ['Size', 'Background']) {
      const options = card.getByRole('group', { name });
      const lines = await options
        .locator('label')
        .evaluateAll((all) => all.map((option) => option.getBoundingClientRect().top));
      expect(new Set(lines).size, `${name} at ${width}px`).toBe(1);
      widths.push((await options.boundingBox())?.width);
    }
    expect(widths[0], `${width}px`).toBe(widths[1]);
  }
  await page.context().close();
});
