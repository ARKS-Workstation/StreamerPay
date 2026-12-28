import { expect, test, type Page } from '@playwright/test';
import { chipTint, composite, themeColors, tintedMoneyStates } from '@sp/ui';

/** UI checks for money, state chips, codes, copy fields and the table (design 2.3, 7.2, 8.1). */

const panel = (page: Page) => page.locator('[data-product-gallery="dark"]');
const dark = themeColors('dark');

/** A computed colour as 8-bit channels, whatever form the browser writes it in. */
function channels(css: string): number[] {
  const srgb = /color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)/.exec(css);
  if (srgb) return srgb.slice(1, 4).map((v) => Math.round(Number(v) * 255));
  const rgb = /rgba?\((\d+), (\d+), (\d+)/.exec(css);
  return rgb ? rgb.slice(1, 4).map(Number) : [];
}

test('fills each state chip with its colour mixed 14% into surface-1, opaque', async ({ page }) => {
  await page.goto('/dev/design');
  for (const token of tintedMoneyStates) {
    const state = token.replace('money-', '').replace('-', '_');
    const chip = panel(page).locator(`[data-state-chip="${state}"]`).first();
    const fill = channels(await chip.evaluate((el) => getComputedStyle(el).backgroundColor));
    const expected = composite(dark[token], chipTint, dark['surface-1']);
    fill.forEach((c, i) => expect(Math.abs(c - (expected[i] ?? 0))).toBeLessThanOrEqual(1));
  }
  // Paid is solid, Reserved an outline.
  await expect(panel(page).locator('[data-state-chip="paid"]')).toHaveCSS(
    'background-color',
    'rgb(238, 240, 242)',
  );
  await expect(panel(page).locator('[data-state-chip="reserved"]')).toHaveCSS(
    'background-color',
    'rgba(0, 0, 0, 0)',
  );
});

test('masks every amount before render in streamer-safe mode', async ({ page }) => {
  await page.goto('/dev/design');
  const gallery = panel(page);
  await expect(gallery).toContainText('$1,204.50');
  await gallery.locator('[data-safe-toggle]').click();
  await expect(gallery.locator('[data-safe-toggle]')).toHaveText('Streamer-safe on');
  const html = await gallery.innerHTML();
  for (const amount of ['1,204.50', '7.62', '25.00', '4.20', '12.04', '5.08']) {
    expect({ amount, shown: html.includes(amount) }).toEqual({ amount, shown: false });
  }
  await expect(gallery.getByRole('img', { name: 'Amount hidden' }).first()).toBeVisible();
  // The overlay URL stays masked and cannot be revealed.
  await expect(gallery.getByRole('button', { name: 'Reveal' })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  expect(html).not.toContain('k3y5ecr3tt0k3n');
});

test('copies the code with one button and shows Copied', async ({ browser }) => {
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  await page.goto('/dev/design');
  const chip = panel(page).getByRole('button', { name: 'Copy code MAYA' }).first();
  await chip.click();
  await expect(panel(page).getByRole('button', { name: 'Copied code MAYA' }).first()).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('MAYA');
  await panel(page).getByRole('button', { name: 'Copy Overlay URL' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    'streamerpay.example/o#k3y5ecr3tt0k3nf0rd3m0',
  );

  // Beside a link the check snaps in, and neither the button nor the link moves (6.2, 6.3).
  const field = panel(page).locator('[data-copy-field="shown"]').first();
  const boxes = () =>
    Promise.all([field.getByRole('group').boundingBox(), field.locator('button').boundingBox()]);
  const before = await boxes();
  await field.getByRole('button', { name: 'Copy Link for Horror' }).click();
  await expect(field.getByRole('button', { name: 'Copied Link for Horror' })).toBeVisible();
  await expect(field.locator('.sp-check-in')).toHaveCSS('animation-name', 'sp-check-in');
  await expect.poll(boxes).toEqual(before);
  await context.close();
});

test('keeps the domain and the code visible when a link is cut', async ({ page }) => {
  await page.setViewportSize({ width: 520, height: 900 });
  await page.goto('/dev/design');
  const field = panel(page).getByRole('group', { name: 'Link for Horror' });
  const start = field.getByText('streamerpay.example/games/horror', { exact: true });
  const end = field.locator('bdi');
  await expect(end).toHaveText('?code=MAYA');
  // The link gives way in the middle: its first letters and all of the code are in the field.
  expect(await start.evaluate((part) => part.scrollWidth > part.clientWidth)).toBe(true);
  const [box, first, code] = await Promise.all(
    [field, start, end].map(async (part) => {
      const { x, y, width } = (await part.boundingBox()) ?? { x: 0, y: 0, width: 0 };
      return { left: x, right: x + width, top: y, width };
    }),
  );
  // On one line, give or take a pixel of rounding.
  expect(Math.abs((first?.top ?? 0) - (code?.top ?? 99))).toBeLessThan(4);
  expect(first?.width).toBeGreaterThan(48);
  expect(first?.left).toBeGreaterThanOrEqual(box?.left ?? 0);
  expect(code?.right).toBeLessThanOrEqual(box?.right ?? 0);
});

test('navigates the table with j, k, Enter and x, with a sticky header and sorting', async ({
  page,
}) => {
  await page.goto('/dev/design');
  const table = page.locator('[data-sales-table="dark"]');
  const rows = table.locator('tbody tr');
  expect((await rows.first().boundingBox())?.height).toBe(40);
  await rows.first().focus();
  await page.keyboard.press('j');
  await expect(rows.nth(1)).toBeFocused();
  await page.keyboard.press('x');
  await expect(rows.nth(1)).toHaveAttribute('aria-selected', 'true');
  expect(
    await rows
      .nth(1)
      .locator('td')
      .first()
      .evaluate((el) => getComputedStyle(el).boxShadow),
  ).toContain('255, 210, 63');
  await page.keyboard.press('Enter');
  await expect(table.locator('[data-opened]')).toHaveText(/Opened s\d/);
  await expect(table.locator('thead th').first()).toHaveCSS('position', 'sticky');
  await table.getByRole('button', { name: 'Amount' }).click();
  await expect(table.getByRole('columnheader', { name: /Amount/ })).toHaveAttribute(
    'aria-sort',
    'ascending',
  );
  await expect(rows.first()).toContainText('−$7.62');
});
