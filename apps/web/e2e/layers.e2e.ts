import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

/** UI checks for dialogs, sheets and toasts on `/dev/design` (design 6.2, 6.3, 7.2). */

const trigger = (page: Page, id: string) => page.locator(`[data-dialog-trigger="${id}"]`);
const IDENTITY = new Set(['none', 'matrix(1, 0, 0, 1, 0, 0)']);

test('opens a dialog from the keyboard, keeps focus in it and returns it on Esc', async ({
  page,
}) => {
  await page.goto('/dev/design');
  const open = trigger(page, 'site:default');
  await open.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Bank details' });
  await expect(dialog).toBeVisible();
  for (let i = 0; i < 6; i += 1) {
    await page.keyboard.press('Tab');
    expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  }
  // Esc closes the top layer first: a tooltip, if the close button has focus, then the dialog.
  // A closing tooltip stays in the DOM while it fades, so press again until the dialog is gone.
  await expect(async () => {
    if ((await dialog.count()) > 0) await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0, { timeout: 1000 });
  }).toPass();
  await expect(open).toBeFocused();
});

test('restates a destructive action, starts on Cancel and repeats the verb', async ({ page }) => {
  await page.goto('/dev/design');
  await trigger(page, 'site:destructive').click();
  const dialog = page.getByRole('dialog', { name: 'Mark this batch paid?' });
  await expect(
    dialog.getByText('Mark batch 2027-02 paid: 214 transfers, $18,240.11'),
  ).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await expect(dialog.getByRole('button', { name: 'Mark paid' })).toBeVisible();
  // No accessibility violations with the dialog open.
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag22aa'])
    .analyze();
  expect(results.violations.map((v) => v.id)).toEqual([]);
  await page.keyboard.press('Escape');
});

test('closes from the scrim, and holds an async confirm open until it settles', async ({
  page,
}) => {
  await page.goto('/dev/design');
  await trigger(page, 'site:confirm').click();
  const dialog = page.getByRole('dialog', { name: 'Regenerate the overlay URL?' });
  const confirm = dialog.getByRole('button', { name: /Regenerate URL/ });
  await confirm.click();
  await expect(confirm).toHaveAttribute('aria-busy', 'true');
  await expect(dialog).toHaveCount(0);
  await trigger(page, 'site:default').click();
  await page.mouse.click(5, 5);
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('animates on the site, appears at once in the console', async ({ page }) => {
  await page.goto('/dev/design');
  await trigger(page, 'site:default').click();
  const site = page.getByRole('dialog', { name: 'Bank details' });
  expect(await site.evaluate((el) => el.getAnimations().length)).toBeGreaterThan(0);
  await page.keyboard.press('Escape');
  await expect(site).toHaveCount(0);
  await trigger(page, 'console:default').click();
  const console = page.getByRole('dialog', { name: 'Bank details' });
  await expect(console).toHaveAttribute('data-animated', 'false');
  expect(await console.evaluate((el) => el.getAnimations().length)).toBe(0);
});

test('is a bottom sheet on a phone, travelling up unless motion is reduced', async ({
  browser,
}) => {
  for (const reducedMotion of ['no-preference', 'reduce'] as const) {
    const context = await browser.newContext({
      viewport: { width: 375, height: 740 },
      reducedMotion,
    });
    const page = await context.newPage();
    await page.goto('/dev/design');
    await trigger(page, 'site:default').click();
    const sheet = page.getByRole('dialog', { name: 'Bank details' });
    const moves = await sheet.evaluate((el) =>
      el.getAnimations().map((animation) => {
        animation.pause();
        animation.currentTime = 0;
        return getComputedStyle(el).transform;
      }),
    );
    if (reducedMotion === 'reduce') expect(moves.every((t) => IDENTITY.has(t))).toBe(true);
    else expect(moves.some((t) => !IDENTITY.has(t))).toBe(true);
    await sheet.evaluate((el) => el.getAnimations().forEach((a) => a.finish()));
    const box = await sheet.boundingBox();
    expect(Math.round((box?.y ?? 0) + (box?.height ?? 0))).toBe(740);
    expect(box?.width).toBe(375);
    await context.close();
  }
});

test('shows toasts for the hold time, pauses while pointed at, keeps errors and stacks three', async ({
  page,
}) => {
  await page.clock.install();
  await page.goto('/dev/design');
  const toasts = page.locator('.sp-toast[data-state="open"]');

  await page.locator('[data-toast-trigger="success"]').click();
  await expect(toasts).toHaveCount(1);
  await expect(toasts.first()).toHaveText(/Link made\./);
  // Its icon, its title and its button stand in one line.
  const middles = await toasts
    .first()
    .locator('svg, .t-h4, button')
    .evaluateAll((parts) =>
      parts.map((part) => {
        const { top, height } = part.getBoundingClientRect();
        return Math.round(top + height / 2);
      }),
    );
  expect(new Set(middles).size).toBe(1);
  // Pointed at, the timer stops.
  await toasts.first().hover();
  await page.clock.runFor(8000);
  await expect(toasts).toHaveCount(1);
  await page.mouse.move(5, 5);
  await page.clock.runFor(5500);
  await expect(toasts).toHaveCount(0);

  await page.locator('[data-toast-trigger="danger"]').click();
  await page.mouse.move(5, 5);
  await page.clock.runFor(60_000);
  await expect(toasts).toHaveCount(1);
  await toasts.first().getByRole('button', { name: 'Dismiss' }).click();
  await expect(toasts).toHaveCount(0);

  await page.locator('[data-toast-trigger="four"]').click();
  await expect(toasts).toHaveCount(3);
  await expect(toasts).toHaveText([/Two\./, /Three\./, /Four\./]);
});
