import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';

/**
 * The page is as it will stay. It has loaded, styles included, after a form that led to it.
 * Entrances are over: axe reads only what can be seen, and a fading letter cannot yet. And its
 * title is there: Next.js takes it away for an instant on a refresh.
 */
async function settled(page: Page): Promise<void> {
  await page.waitForLoadState();
  await expect(page).toHaveTitle(/\S/);
  await page.evaluate(async () => {
    const entrances = document
      .getAnimations()
      .filter(
        (animation) =>
          animation.playState === 'running' &&
          animation.timeline instanceof DocumentTimeline &&
          animation.effect?.getComputedTiming().endTime !== Infinity,
      );
    await Promise.allSettled(entrances.map((animation) => animation.finished));
  });
}

/** WCAG 2.2 A and AA (design 11): the page has no violations axe can find. */
export async function expectNoAxeViolations(page: Page): Promise<void> {
  await settled(page);
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    // The Next.js development overlay is not part of the page.
    .exclude('nextjs-portal')
    .analyze();
  expect(
    results.violations.map((v) => ({
      rule: v.id,
      nodes: v.nodes.slice(0, 5).map((n) => n.target.join(' ')),
    })),
  ).toEqual([]);
}
