import { expect, test, type Page } from '@playwright/test';
import { themeColors } from '@sp/ui/tokens';

/**
 * UI checks for the form controls on `/dev/design` (design 7.1, 7.2): keyboard use of tabs,
 * radios and the segmented control, the code field, errors, focus and hover. The axe scan of the
 * whole gallery (buttons.e2e.ts) covers these too.
 */

const rgb = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return `rgb(${r}, ${g}, ${b})`;
};
const dark = themeColors('dark');
const panel = (page: Page) => page.locator('[data-form-gallery="dark"]');
const sample = (page: Page, id: string) => page.locator(`[data-sample="dark:${id}"]`);

test('moves between tabs with the arrow keys, and the line follows', async ({ page }) => {
  await page.goto('/dev/design');
  const tabs = panel(page).getByRole('tablist');
  const first = tabs.getByRole('tab', { name: 'Nightbot' });
  const line = tabs.locator('[data-tab-line]');
  const before = await line.evaluate((el) => getComputedStyle(el).transform);
  await first.focus();
  await page.keyboard.press('ArrowRight');
  const second = tabs.getByRole('tab', { name: 'StreamElements' });
  await expect(second).toBeFocused();
  await expect(second).toHaveAttribute('aria-selected', 'true');
  await expect(panel(page).getByRole('tabpanel')).toHaveText(
    'The same three commands for StreamElements.',
  );
  await expect.poll(() => line.evaluate((el) => getComputedStyle(el).transform)).not.toBe(before);
  await page.keyboard.press('End');
  await expect(tabs.getByRole('tab', { name: 'Other bots' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
});

test('moves through radios and the segmented control with the arrow keys', async ({ page }) => {
  await page.goto('/dev/design');
  const iban = panel(page).getByRole('radio', { name: 'IBAN' });
  await iban.focus();
  await page.keyboard.press('ArrowDown');
  await expect(panel(page).getByRole('radio', { name: 'Local account' })).toBeChecked();
  const stream = panel(page).getByRole('radio', { name: 'This stream' });
  await stream.focus();
  await page.keyboard.press('ArrowRight');
  await expect(panel(page).getByRole('radio', { name: 'Today' })).toBeChecked();
  await expect(panel(page).getByRole('radio', { name: 'Today' })).toBeFocused();
});

test('submits the code at the sixth digit, shakes and counts tries when wrong', async ({
  page,
}) => {
  await page.goto('/dev/design');
  const code = sample(page, 'code');
  // Set in mono-xl (design 7.2), as large as the code it is copied from.
  await expect(code).toHaveCSS('font-size', '32px');
  await code.click();
  await page.keyboard.type('111111');
  await expect(code).toHaveAccessibleDescription("That code didn't match. 2 tries left.");
  await expect(code).toHaveAttribute('aria-invalid', 'true');
  await expect(code).toHaveClass(/sp-shake/);
  await expect(code).toHaveCSS('border-color', rgb(dark.danger));
  // Paste replaces it: only the digits are kept, and it submits again.
  await code.fill('');
  await code.evaluate((el: HTMLInputElement) => {
    const data = new DataTransfer();
    data.setData('text/plain', 'Code: 123 456');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true }));
  });
  await page.keyboard.insertText('Code: 123 456');
  await expect(code).toHaveValue('123456');
  await expect(code).toHaveAccessibleDescription('Signed in.');
});

test('shows errors in danger with the message linked, and keeps the input', async ({ page }) => {
  await page.goto('/dev/design');
  const field = sample(page, 'text:error');
  await expect(field).toHaveCSS('border-color', rgb(dark.danger));
  await expect(field).toHaveAccessibleDescription('Enter an email address like maya@example.com.');
  await expect(field).toHaveValue('maya@');
});

test('rings a focused field, steps up on hover, and says why one cannot be used', async ({
  page,
}) => {
  await page.goto('/dev/design');
  const field = sample(page, 'text:default');
  await field.focus();
  expect(await field.evaluate((el) => getComputedStyle(el).boxShadow)).toContain(rgb(dark.focus));
  const select = sample(page, 'select:default');
  await select.hover();
  await expect(select).toHaveCSS('background-color', rgb(dark['surface-3']));
  const disabled = sample(page, 'text:disabled');
  await disabled.focus();
  await expect(disabled).toBeFocused();
  await expect(disabled).toHaveAccessibleDescription('Verify your email first.');
  await page.keyboard.type('x');
  await expect(disabled).toHaveValue('maya@example.com');
  const readOnly = sample(page, 'text:readonly');
  await expect(readOnly).toHaveCSS('background-color', rgb(dark['surface-1']));
});

test('toggles checkboxes and switches, on in the accent colour', async ({ page }) => {
  await page.goto('/dev/design');
  const box = sample(page, 'checkbox:off');
  await panel(page).getByText('Email me about launches').click();
  await expect(box).toBeChecked();
  await expect(box).toHaveCSS('background-color', rgb(dark.accent));
  const calm = panel(page).getByRole('switch', { name: 'Calm alerts' });
  await calm.focus();
  await page.keyboard.press('Space');
  await expect(calm).toHaveAttribute('aria-checked', 'true');
  await expect(calm).toHaveCSS('background-color', rgb(dark.accent));
  const early = panel(page).getByRole('switch', { name: 'Early builds' });
  // Playwright, like assistive tech, sees it as not enabled; a forced click must change nothing.
  await expect(early).toBeDisabled();
  await early.click({ force: true });
  await expect(early).toHaveAttribute('aria-checked', 'false');
  await expect(early).toHaveAccessibleDescription("Unlocks once you're a proven seller.");
});
