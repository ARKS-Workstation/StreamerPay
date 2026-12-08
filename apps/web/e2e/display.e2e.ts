import { expect, test, type Page } from '@playwright/test';
import { themeColors } from '@sp/ui/tokens';

/** UI checks for banners, skeletons, keycaps, avatars and LIVE on `/dev/design` (design 7.2). */

const panel = (page: Page) => page.locator('[data-display-gallery="dark"]');

test('shows a skeleton only after 300ms', async ({ page }) => {
  await page.goto('/dev/design');
  const block = panel(page).locator('[data-skeleton="line"]').first();
  const opacityAt = (ms: number) =>
    block.evaluate((el, at) => {
      const appear = el
        .getAnimations()
        .find((a) => (a as CSSAnimation).animationName === 'sp-fade-in');
      if (!appear) return null;
      appear.pause();
      appear.currentTime = at;
      return Number(getComputedStyle(el).opacity);
    }, ms);
  expect(await opacityAt(0)).toBe(0);
  expect(await opacityAt(290)).toBe(0);
  expect(await opacityAt(420)).toBeGreaterThan(0.5);
  await expect(block).toHaveAttribute('aria-hidden', 'true');
});

test('dismisses an ordinary banner, never a critical one', async ({ page }) => {
  await page.goto('/dev/design');
  const banners = panel(page);
  await expect(banners.getByRole('alert')).toHaveText(/Checkout is paused/);
  await expect(banners.getByRole('alert').getByRole('button')).toHaveCount(0);
  const warning = banners.getByRole('status').filter({ hasText: 'Payouts are a day late' });
  await warning.getByRole('button', { name: 'Dismiss' }).click();
  await expect(warning).toHaveCount(0);
});

test('draws keycaps with an edge, round avatars at three sizes, and a still LIVE dot', async ({
  page,
}) => {
  await page.goto('/dev/design');
  const key = panel(page).locator('kbd').first();
  await expect(key).toHaveCSS('border-bottom-width', '2px');
  await expect(key).toHaveCSS('border-top-width', '1px');
  for (const size of [32, 48, 96]) {
    const avatar = panel(page)
      .locator('[data-avatar]')
      .filter({ has: page.locator(':scope') })
      .nth([32, 48, 96].indexOf(size));
    const box = await avatar.boundingBox();
    expect([box?.width, box?.height]).toEqual([size, size]);
  }
  // A picture that fails to load falls back to the letter.
  const broken = panel(page).locator('[data-avatar]').nth(3);
  await expect(broken).toHaveAttribute('data-avatar', 'letter');
  await expect(broken).toHaveText('N');
  const dot = panel(page).getByText('LIVE').locator('span');
  await expect(dot).toHaveCSS(
    'background-color',
    (() => {
      const [r, g, b] = [1, 3, 5].map((i) =>
        parseInt(themeColors('dark').live.slice(i, i + 2), 16),
      );
      return `rgb(${r}, ${g}, ${b})`;
    })(),
  );
  expect(await dot.evaluate((el) => el.getAnimations().length)).toBe(0);
});
