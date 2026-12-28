import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { dashboardOf, newCreator, type E2eCreator } from './support/creator';
import { withAdmin } from './support/db';
import { press, taken } from './support/press';
import { CHANGES_GAMES } from './support/tags';

/**
 * The stream overlay on the Tools page (plan 9.7; design 7.2, 8.1, 8.3): its address is a secret that
 * shows only when they ask, and what they change there is what the overlay reads.
 */

const DESKTOP = { width: 1440, height: 1000 };
const TOOLS = '/dashboard/tools';
const URL_LEFT_OF_SECRET = /\/o#$/;

const open = async (
  browser: Browser,
  options: Parameters<typeof dashboardOf>[2] = {},
): Promise<{ page: Page; creator: E2eCreator; card: ReturnType<Page['locator']> }> => {
  const creator = await newCreator();
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP, ...options });
  await page.goto(TOOLS);
  return { page, creator, card: page.locator('[data-overlay-card]') };
};
const toast = (page: Page) => page.locator('.sp-toast[data-state="open"]');
const copied = (page: Page) => page.evaluate(() => navigator.clipboard.readText());
const saved = (creator: E2eCreator) =>
  withAdmin(async (sql) => {
    const [row] = await sql<Record<string, unknown>[]>`
      SELECT alert_at, counter_at, counter, calm FROM overlay_settings
      WHERE creator_id = ${creator.creatorId}
    `;
    return row ? { ...row } : null;
  });

test('copies its address without showing it, and shows it only when asked', async ({ browser }) => {
  const { page, card } = await open(browser);
  const field = card.locator('[data-copy-field]');
  await expect(field).toHaveAttribute('data-copy-field', 'masked');
  await expect(field.getByRole('group', { name: 'Overlay URL' })).toContainText('/o#••••••••');
  await press(card.getByRole('button', { name: 'Copy Overlay URL' }));
  await expect(card.getByRole('button', { name: 'Copied Overlay URL' })).toBeVisible();
  const url = await copied(page);
  const [, token = ''] = url.split('#');
  expect(token).toMatch(/^spo_[A-Za-z0-9_-]{43}$/);
  expect(url.slice(0, -token.length)).toMatch(URL_LEFT_OF_SECRET);
  // Neither what the server sent nor what the page is now has it.
  expect(await page.content()).not.toContain(token);
  expect(await (await page.request.get(TOOLS)).text()).not.toContain(token);

  await card.getByRole('button', { name: 'Reveal' }).click();
  await expect(field).toContainText(token);
  await expectNoAxeViolations(page);
  // Streamer-safe mode takes it away, and copying works on.
  await page.keyboard.press('s');
  await expect(field).toHaveAttribute('data-copy-field', 'masked');
  expect(await page.content()).not.toContain(token);
  await expect(card.getByRole('button', { name: 'Reveal' })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  await page.evaluate(() => navigator.clipboard.writeText(''));
  await card.getByRole('button', { name: /^Cop(y|ied) Overlay URL$/ }).click();
  await expect.poll(() => copied(page)).toBe(url);
  await page.context().close();
});

test('gives another address once they are sure, and the old one is over', async ({ browser }) => {
  const { page, card, creator } = await open(browser);
  const live = () =>
    withAdmin(async (sql) => {
      const rows = await sql<{ live: boolean }[]>`
        SELECT revoked_at IS NULL AS live FROM overlay_tokens
        WHERE creator_id = ${creator.creatorId} ORDER BY created_at
      `;
      return rows.map((row) => row.live);
    });
  await press(card.getByRole('button', { name: 'Reveal' }));
  await expect(card.locator('[data-copy-field]')).toHaveAttribute('data-copy-field', 'shown');
  await press(card.getByRole('button', { name: 'Copy Overlay URL' }));
  await expect(card.getByRole('button', { name: 'Copied Overlay URL' })).toBeVisible();
  const old = await copied(page);

  const dialog = page.getByRole('dialog');
  await press(card.getByRole('button', { name: 'Regenerate URL' }));
  await expect(dialog).toContainText(
    'The old URL stops working right away. Paste the new one into OBS.',
  );
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  expect(await live()).toEqual([true]);
  await press(card.getByRole('button', { name: 'Regenerate URL' }));
  await dialog.getByRole('button', { name: 'Regenerate URL' }).click();
  await expect(toast(page)).toContainText('New URL ready.');
  expect(await live()).toEqual([false, true]);
  // What was on show is gone with it.
  await expect(card.locator('[data-copy-field]')).toHaveAttribute('data-copy-field', 'masked');
  await press(card.getByRole('button', { name: 'Copy Overlay URL' }));
  await expect(card.getByRole('button', { name: 'Copied Overlay URL' })).toBeVisible();
  expect(await copied(page)).not.toBe(old);
  await page.context().close();
});

test('sends a test alert, marked as one', async ({ browser }) => {
  const { page, card, creator } = await open(browser);
  await press(card.getByRole('button', { name: 'Send test alert' }));
  await expect(toast(page)).toContainText('Test alert sent. Check OBS.');
  const events = await withAdmin(
    (sql) => sql`SELECT kind, is_test FROM sale_events WHERE creator_id = ${creator.creatorId}`,
  );
  expect([...events]).toEqual([{ kind: 'sale', is_test: true }]);
  await page.context().close();
});

test('says why nothing would show while their account is suspended', async ({ browser }) => {
  const { page, card, creator } = await open(browser);
  const test = card.getByRole('button', { name: 'Send test alert' });
  await expect(test).not.toHaveAttribute('aria-disabled', 'true');
  await withAdmin(
    (sql) => sql`UPDATE creators SET status = 'suspended' WHERE id = ${creator.creatorId}`,
  );
  await page.reload();
  await expect(test).toHaveAttribute('aria-disabled', 'true');
  await expect(test).toHaveAccessibleDescription(
    'Your overlay is empty while your account is suspended.',
  );
  await page.context().close();
});

test('puts the alert and the counter where they want them, by hand and by keyboard', async ({
  browser,
}) => {
  const { page, card, creator } = await open(browser);
  const place = (name: string | RegExp) => card.getByRole('radio', { name });
  await expect(place('Top center')).toBeChecked();
  await expect(place('Top right. The counter is here.')).toBeDisabled();
  await press(place('Bottom left'));
  await expect(place('Bottom left')).toBeChecked();
  await expect
    .poll(() => saved(creator))
    .toMatchObject({ alert_at: 'bottom_left', counter_at: 'top_right' });

  // The counter, with the keys alone: up from the bottom right, then left past nothing.
  await card.getByRole('radio', { name: 'Counter', exact: true }).focus();
  await page.keyboard.press('Space');
  await expect(place('Top right')).toBeChecked();
  await page.keyboard.press('Tab');
  await expect(place('Top right')).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(place('Top center')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  // Bottom left has the alert, so the nearest one that is free is on the right.
  await expect(place('Bottom right')).toBeChecked();
  await expect
    .poll(() => saved(creator))
    .toMatchObject({ alert_at: 'bottom_left', counter_at: 'bottom_right' });
  await page.reload();
  await expect(place('Bottom left')).toBeChecked();
  await expect(place('Bottom right. The counter is here.')).toBeDisabled();
  await page.context().close();
});

test('counts what they choose, starts again at 0, and can be calm', async ({ browser }) => {
  const { page, card, creator } = await open(browser);
  const counter = card.getByRole('combobox', { name: 'Counter' });
  // Nothing is sold yet, so until they choose it counts the people who want to hear of a launch.
  await expect(counter).toHaveValue('signups');
  await press(card.getByRole('switch', { name: 'Calm alerts' }));
  await counter.selectOption('stream');
  await expect(card.locator('[data-part="counter"]')).toContainText('Sales this stream');
  await expect.poll(() => saved(creator)).toMatchObject({ counter: 'stream', calm: true });
  await withAdmin(
    (sql) => sql`
      INSERT INTO sale_events (creator_id, game_id, kind, is_test)
      SELECT ${creator.creatorId}, id, 'sale', false FROM games WHERE slug = 'horror'
    `,
  );
  await page.reload();
  await expect(card.locator('[data-part="counter"]')).toContainText('1');
  await press(card.getByRole('button', { name: 'Reset to 0' }));
  await expect(card.locator('[data-part="counter"]')).toContainText('0');

  // Without a counter its place is free for the alert.
  await counter.selectOption('off');
  await expect(card.locator('[data-part="counter"]')).toHaveCount(0);
  await card.getByRole('radio', { name: 'Top right' }).click();
  await expect
    .poll(() => saved(creator))
    .toMatchObject({ alert_at: 'top_right', counter_at: 'top_center', counter: 'off' });
  await expectNoAxeViolations(page);
  await page.context().close();
});

const box = async (part: Locator) => {
  const found = await part.boundingBox();
  if (!found) throw new Error('It is not on the page');
  return found;
};

test('keeps everything in its place, and what may be seen of its address on the screen', async ({
  browser,
}) => {
  const { page, card } = await open(browser);
  const counter = card.getByRole('combobox', { name: 'Counter' });
  await expect(counter).toHaveValue('signups');
  const { width } = await box(counter);
  for (const kind of ['stream', 'today', 'off']) {
    await counter.selectOption(kind);
    await expect(counter).toHaveValue(kind);
    expect((await box(counter)).width, kind).toBe(width);
  }

  // In streamer-safe mode the line that says why stands under the row, which stays a row.
  const field = card.locator('[data-copy-field]');
  const reveal = card.getByRole('button', { name: 'Reveal' });
  const copy = card.getByRole('button', { name: 'Copy Overlay URL' });
  await page.keyboard.press('s');
  await expect(reveal).toHaveAccessibleDescription('Hidden while streamer-safe is on.');
  const address = field.getByRole('group', { name: 'Overlay URL' });
  const { y } = await box(address);
  expect([(await box(reveal)).y, (await box(copy)).y]).toEqual([y, y]);
  await reveal.click({ force: true });
  await expect(field).toHaveAttribute('data-copy-field', 'masked');

  // A phone has no room for it beside two buttons, so it has a line of its own.
  for (const phone of [375, 320]) {
    await page.setViewportSize({ width: phone, height: 800 });
    expect((await box(address)).width, `${phone}px`).toBe((await box(card)).width);
    const cut = await address
      .locator('span[aria-hidden] *')
      .evaluateAll(
        (parts) => parts.filter((part) => part.scrollWidth > part.clientWidth + 1).length,
      );
    expect(cut, `${phone}px`).toBe(0);
  }
  await page.context().close();
});

test(
  'says why no test alert goes out while a founder has paused them',
  {
    tag: CHANGES_GAMES,
  },
  async ({ browser }) => {
    const pause = (isOn: boolean) =>
      withAdmin((sql) =>
        sql.begin(async (tx) => {
          await tx`SET LOCAL session_replication_role = replica`;
          await tx`UPDATE runtime_switches SET is_on = ${isOn} WHERE name = 'overlay_alerts'`;
        }),
      );
    await pause(false);
    try {
      const { page, card, creator } = await open(browser);
      const send = card.getByRole('button', { name: 'Send test alert' });
      await expect(async () => {
        await page.reload();
        await expect(send).toHaveAccessibleDescription(
          'Alerts are paused for everyone right now. They come back by themselves.',
          { timeout: 500 },
        );
      }).toPass();
      await expect(send).toHaveAttribute('aria-disabled', 'true');
      // The other button stays beside it.
      const other = await box(card.getByRole('button', { name: 'Regenerate URL' }));
      const { x, y, width } = await box(send);
      expect(other.y).toBe(y);
      expect(other.x - x - width).toBeLessThan(16);
      await taken(send);
      await send.click({ force: true });
      const [sent] = await withAdmin(
        (sql) => sql`SELECT 1 FROM sale_events WHERE creator_id = ${creator.creatorId}`,
      );
      expect(sent).toBeUndefined();
      await expectNoAxeViolations(page);
      await page.context().close();
    } finally {
      await pause(true);
    }
  },
);
