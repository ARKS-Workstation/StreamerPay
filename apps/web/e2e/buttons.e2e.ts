import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { themeColors } from '@sp/ui/tokens';

/**
 * UI checks for the buttons on `/dev/design` (design 7.1, 7.2, 11): accessibility rules in both
 * page themes, the focus ring, hover and press, the loading width, disabled with a reason, the
 * icon button's tooltip and the sign-in buttons.
 */

const rgb = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return `rgb(${r}, ${g}, ${b})`;
};
const sample = (page: Page, id: string) => page.locator(`[data-sample="${id}"]`);

for (const theme of ['dark', 'light'] as const) {
  test(`has no accessibility violations (axe, ${theme} page)`, async ({ browser }) => {
    const context = await browser.newContext();
    await context.addCookies([{ name: 'sp_theme', value: theme, domain: 'localhost', path: '/' }]);
    const page = await context.newPage();
    await page.goto('/dev/design');
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze();
    expect(
      results.violations.map((v) => ({
        rule: v.id,
        nodes: v.nodes.slice(0, 5).map((n) => n.target.join(' ')),
      })),
    ).toEqual([]);
    await context.close();
  });
}

test('draws the focus ring for keyboard focus, never animated in', async ({ page }) => {
  await page.goto('/dev/design');
  const button = sample(page, 'dark:primary:default');
  await button.focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(button).toBeFocused();
  const style = await button.evaluate((el) => {
    const s = getComputedStyle(el);
    return { shadow: s.boxShadow, transition: s.transitionProperty };
  });
  const focus = rgb(themeColors('dark').focus);
  expect(style.shadow).toContain(focus);
  expect(style.transition).not.toMatch(/box-shadow|all/);
});

test('steps up on hover and goes to the pressed colour, and a disabled one does neither', async ({
  page,
}) => {
  await page.goto('/dev/design');
  const dark = themeColors('dark');
  const primary = sample(page, 'dark:primary:default');
  await primary.hover();
  await expect(primary).toHaveCSS('background-color', rgb(dark['accent-hover']));
  await page.mouse.down();
  await expect(primary).toHaveCSS('background-color', rgb(dark['accent-press']));
  await page.mouse.up();
  const secondary = sample(page, 'dark:secondary:default');
  await secondary.hover();
  await expect(secondary).toHaveCSS('background-color', rgb(dark['surface-3']));
  const disabled = sample(page, 'dark:primary:disabled');
  await disabled.hover();
  await expect(disabled).toHaveCSS('background-color', rgb(dark['surface-2']));
  await expect(disabled).toHaveCSS('cursor', 'not-allowed');
  await expect(disabled).toHaveCSS('color', rgb(dark['text-disabled']));
});

test('keeps its width while loading', async ({ page }) => {
  await page.goto('/dev/design');
  for (const variant of ['primary', 'secondary', 'ghost', 'danger']) {
    const normal = await sample(page, `dark:${variant}:default`).boundingBox();
    const loading = await sample(page, `dark:${variant}:loading`).boundingBox();
    expect({ variant, width: loading?.width }).toEqual({ variant, width: normal?.width });
    await expect(sample(page, `dark:${variant}:loading`)).toHaveAttribute('aria-busy', 'true');
  }
});

test('says why a button is disabled', async ({ page }) => {
  await page.goto('/dev/design');
  const disabled = sample(page, 'light:primary:disabled');
  await expect(disabled).toHaveAttribute('aria-disabled', 'true');
  await expect(disabled).toHaveAccessibleDescription('Add bank details first');
});

test('shows the sizes of design 5.2: 32, 40 and 48', async ({ page }) => {
  await page.goto('/dev/design');
  for (const [size, height] of [
    ['sm', 32],
    ['md', 40],
    ['lg', 48],
  ] as const) {
    expect((await sample(page, `dark:size:${size}`).boundingBox())?.height).toBe(height);
  }
  const icon = await sample(page, 'dark:icon:ghost').boundingBox();
  expect([icon?.width, icon?.height]).toEqual([40, 40]);
});

test('names an icon button in a tooltip on focus', async ({ page }) => {
  await page.goto('/dev/design');
  await sample(page, 'dark:icon:ghost').focus();
  await expect(page.getByRole('tooltip')).toHaveText('Copy link');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('tooltip')).toHaveCount(0);
});

test('sign-in buttons are 48px, wear their brand colours and load after a click', async ({
  page,
}) => {
  await page.goto('/dev/design');
  const twitch = page
    .locator('[data-button-gallery="dark"]')
    .getByRole('link', { name: 'Sign in with Twitch' })
    .first();
  expect((await twitch.boundingBox())?.height).toBe(48);
  await expect(twitch).toHaveCSS('background-color', 'rgb(145, 70, 255)');
  await expect(twitch).toHaveCSS('color', 'rgb(255, 255, 255)');
  await twitch.click();
  await expect(twitch).toHaveAttribute('aria-busy', 'true');
  // Google's own light button on a light panel, its dark one on a dark panel.
  const google = (theme: string) =>
    page
      .locator(`[data-button-gallery="${theme}"]`)
      .getByRole('link', { name: 'Sign in with Google' });
  await expect(google('dark')).toHaveCSS('background-color', 'rgb(19, 19, 20)');
  await expect(
    page.locator('[data-button-gallery="dark"]').getByText('For YouTube creators'),
  ).toBeVisible();
});
