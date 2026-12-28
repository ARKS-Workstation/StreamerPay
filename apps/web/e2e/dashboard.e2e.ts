import { expect, test, type Browser, type Page } from '@playwright/test';
import { DEVICE_COOKIE_NAME, deviceHash } from '@sp/domain';

import { expectNoAxeViolations } from './support/axe';
import {
  dashboardOf,
  goLive,
  maybeGoLive,
  newCreator,
  unlockInvites,
  type E2eCreator,
} from './support/creator';
import { E2E_PORT, withAdmin } from './support/db';
import { signupLink } from './support/notify';
import { press, taken } from './support/press';

/** The creator's dashboard (plan 9.3, 9.4, design 7.2, 7.3). */

const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1440, height: 1000 };
const ORIGIN = `http://localhost:${E2E_PORT}`;

const open = async (
  browser: Browser,
  path = '/dashboard',
): Promise<{ page: Page; code: string }> => {
  const creator = await newCreator();
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await page.goto(path);
  return { page, code: creator.code };
};

const copied = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

test('a tagged link carries the game, the code and the tag', async ({ browser }) => {
  const { page, code } = await open(browser);
  const maker = page.locator('[data-tagged-link-maker]');
  const tag = maker.getByRole('textbox', { name: 'Tag', exact: true });
  await expect(maker.getByRole('button', { name: /^Copy/ })).toHaveCount(0);

  // Capitals turn small as they are typed.
  await tag.pressSequentially('Ep-12');
  await expect(tag).toHaveValue('ep-12');
  await maker.getByRole('button', { name: 'Copy Link for Horror game, tagged ep-12' }).click();
  expect(await copied(page)).toBe(`${ORIGIN}/games/horror?code=${code}&s=ep-12`);

  await maker.getByLabel('Game', { exact: true }).selectOption({ label: 'SZR racing' });
  await maker.getByRole('button', { name: /^Copy Link for SZR/ }).click();
  expect(await copied(page)).toBe(`${ORIGIN}/games/szr?code=${code}&s=ep-12`);

  // A tag we could not read back makes no link, and says why.
  await tag.fill('my video');
  await expect(maker.getByText('Letters, numbers, - and _ only.')).toBeVisible();
  await expect(tag).toHaveAttribute('aria-invalid', 'true');
  await expect(maker.getByRole('button', { name: /^Cop/ })).toHaveCount(0);
  await expectNoAxeViolations(page);

  // No longer than 32 characters.
  await tag.fill('');
  await tag.pressSequentially('x'.repeat(40));
  await expect(tag).toHaveValue('x'.repeat(32));
  await page.context().close();
});

test('the page link leads to the creator’s own page', async ({ browser }) => {
  const { page, code } = await open(browser);
  await page.getByRole('button', { name: 'Copy Link to your page' }).click();
  expect(await copied(page)).toBe(`${ORIGIN}/c/${code.toLowerCase()}`);
  await page.context().close();
});

/**
 * A minute passes on the page's own clock, and what it brings shows. Another one does when it does
 * not: a minute that passed before the page's scripts had started was not theirs.
 */
async function aMinuteLater(page: Page, brings: () => Promise<void>): Promise<void> {
  await expect(async () => {
    await page.clock.runFor(61_000);
    await brings();
  }).toPass();
}

test('the notify-me counters show confirmed sign-ups, and move while they are watched (plan 9.5)', async ({
  browser,
}) => {
  const creator = await newCreator();
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await page.clock.install();
  await page.goto('/dashboard');
  const count = (game: string) => page.locator(`[data-notify-count="${game}"]`);
  await expect(page.getByText('Drop your link in chat and watch this move.')).toBeVisible();
  for (const [game, title] of [
    ['horror', 'Horror game'],
    ['cozy', 'Cozy platformer'],
    ['szr', 'SZR racing'],
  ] as const) {
    await expect(count(game)).toHaveText(`${title}0confirmed sign-ups`);
  }

  const viewer = (at: number) => `viewer.${at}.${creator.handle}@example.com`;
  const { code } = creator;
  await signupLink(viewer(1), { code, confirmed: true });
  // Not confirmed, and confirmed through another streamer's link: neither is this one's.
  await signupLink(viewer(2), { code });
  await signupLink(viewer(3), { code: 'MAYA', confirmed: true });
  const tag = page.getByRole('textbox', { name: 'Tag', exact: true });
  await tag.fill('half-typed');
  await aMinuteLater(page, () =>
    expect(count('horror')).toHaveText('Horror game1confirmed sign-up', { timeout: 5_000 }),
  );
  await expect(count('cozy')).toHaveText('Cozy platformer0confirmed sign-ups');
  await expect(page.getByText('People who came through your link')).toBeVisible();
  // The page took in the new number, not the place of what the streamer was doing.
  await expect(tag).toHaveValue('half-typed');
  await expect(tag).toBeFocused();
  // Nobody's address is anywhere in the page.
  expect(await page.content()).not.toContain('viewer.');
  await expectNoAxeViolations(page);
  await page.context().close();
});

test('the text kit is ready to paste, with the code, the link and the commission line (plan 9.9)', async ({
  browser,
}) => {
  const creator = await newCreator();
  const { code } = creator;
  // One game was free for them, so its text says so as well.
  await withAdmin(
    (sql) => sql`
      INSERT INTO entitlements (user_id, game_id, kind)
      SELECT ${creator.userId}, id, 'creator' FROM games WHERE slug = 'cozy'
    `,
  );
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await page.goto('/dashboard');
  await page.getByRole('main').getByRole('link', { name: 'Tools' }).click();
  await expect(page.getByRole('heading', { name: 'Tools', level: 1 })).toBeVisible();

  const copy = async (name: string) => {
    await page.getByRole('button', { name: `Copy ${name}`, exact: true }).click();
    return copied(page);
  };
  expect(await copy('Title for Horror game')).toBe(
    `Horror game ep. 1 | code ${code} (I earn a commission)`,
  );
  expect(await copy('YouTube description for Horror game')).toBe(
    `Get an email when Horror game is out, and use code ${code}. I earn a commission when you buy with my code.\n` +
      `${ORIGIN}/games/horror?code=${code}&s=youtube`,
  );
  expect(await copy('Pinned comment for Horror game')).toContain(
    `${ORIGIN}/games/horror?code=${code}&s=pinned`,
  );
  await expectNoAxeViolations(page);

  await page.getByRole('tab', { name: 'Cozy platformer' }).click();
  const free = 'I earn a commission when you buy with my code, and I got this game for free.';
  expect(await copy('Commission line for Cozy platformer')).toBe(free);
  // The copy itself is in the library (design 7.3).
  const copies = page.getByRole('region', { name: 'Your copies' });
  await expect(copies.getByRole('link', { name: 'your library' })).toHaveAttribute(
    'href',
    '/library',
  );
  expect(await copy('YouTube description for Cozy platformer')).toContain(free);

  for (const width of [PHONE.width, 320]) {
    await page.setViewportSize({ ...PHONE, width });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
      `${width}px`,
    ).toBeLessThanOrEqual(0);
  }
  await page.context().close();
});

test('the chat-bot lines have each bot ask us, and show what it will answer (plan 9.8)', async ({
  browser,
}) => {
  const creator = await newCreator();
  const { code, creatorId } = creator;
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await page.goto('/dashboard/tools');
  // They are on the limited tier, and have no copy of ours (Creator Terms 5.4).
  await expect(page.getByRole('region', { name: 'Your copies' })).toContainText(
    'Free copies of our games come with the full tier.',
  );
  const lines = page.getByRole('region', { name: 'Chat-bot lines' });
  const copy = async (name: string) => {
    await lines.getByRole('button', { name: `Copy ${name}`, exact: true }).click();
    return copied(page);
  };
  const answer = (command: string) =>
    lines.locator(`[data-chat-line=${command}]`).getByText('Your bot answers:');

  for (const command of ['code', 'game', 'earn']) {
    expect(await copy(`Nightbot line for !${command}`)).toBe(
      `!commands add !${command} $(urlfetch ${ORIGIN}/chat/${code}/${command})`,
    );
  }
  await expect(answer('code')).toContainText(`Use code ${code} for 10% off`);
  await expect(answer('earn')).toContainText(`Free to join: localhost:${E2E_PORT}/join`);
  await expect(answer('earn')).not.toContainText('ref=');
  await expectNoAxeViolations(page);

  // The other bot, from the keyboard.
  await lines.getByRole('tab', { name: 'Nightbot' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(lines.getByRole('tab', { name: 'StreamElements' })).toBeFocused();
  await expect(lines.getByText('don’t count toward unlocking your invites')).toBeVisible();
  for (const command of ['code', 'game', 'earn']) {
    expect(await copy(`StreamElements line for !${command}`)).toBe(
      `!command add !${command} \${customapi.${ORIGIN}/chat/${code}/${command}}`,
    );
  }
  await expectNoAxeViolations(page);
  for (const width of [PHONE.width, 320]) {
    await page.setViewportSize({ ...PHONE, width });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
      `${width}px`,
    ).toBeLessThanOrEqual(0);
  }

  // Once their invites are unlocked, `!earn` has their link, and says what they earn by it.
  await unlockInvites({ creatorId });
  await page.reload();
  await expect(answer('earn')).toContainText(`/join?ref=${code} `);
  await expect(answer('earn')).toContainText('earns a referral share, paid by us');
  await page.context().close();
});

test('a section with nothing in it yet says what will be there', async ({ browser }) => {
  const { page, code } = await open(browser, '/dashboard/money');
  await page.getByRole('button', { name: 'Copy your link' }).click();
  await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible();
  expect(await copied(page)).toBe(`${ORIGIN}/c/${code.toLowerCase()}`);

  for (const [section, title] of [
    ['money', 'No sales yet.'],
    ['content', 'No streams spotted yet.'],
    ['invite', 'Invites are locked.'],
  ] as const) {
    await page.goto(`/dashboard/${section}`);
    await expect(page.getByRole('heading', { name: title })).toBeVisible();
    await expectNoAxeViolations(page);
  }
  await page.context().close();
});

test('the browser gets its device ID with the dashboard, and not before (plan 13)', async ({
  browser,
}) => {
  const creator = await newCreator();
  const page = await dashboardOf(browser, creator);
  const device = async () =>
    (await page.context().cookies()).find((cookie) => cookie.name === DEVICE_COOKIE_NAME);
  const seen = () =>
    withAdmin(
      (sql) => sql<{ value_hash: string }[]>`
      SELECT value_hash FROM account_sightings
      WHERE user_id = ${creator.userId} AND kind = 'device'
    `,
    );

  for (const path of ['/', '/games/horror', '/join']) await page.goto(path);
  expect(await device()).toBeUndefined();
  await page.goto('/dashboard');
  const given = await device();
  expect(given).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Lax' });
  const days = ((given?.expires ?? 0) - Date.now() / 1000) / 86_400;
  expect(Math.round(days)).toBe(90);

  // It stays the same number, with the same end, and only its hash is with us.
  await page.getByRole('link', { name: 'Settings' }).click();
  await expect(page.getByRole('heading', { name: 'Settings', level: 1 })).toBeVisible();
  await page.goto('/dashboard/money');
  expect(await device()).toEqual(given);
  await expect
    .poll(async () => (await seen()).map((row) => row.value_hash))
    .toEqual([deviceHash(given?.value ?? '')]);
  await page.context().close();
});

test('fits a phone, with nothing to scroll sideways', async ({ browser }) => {
  const { page } = await open(browser);
  for (const width of [PHONE.width, 320]) {
    await page.setViewportSize({ ...PHONE, width });
    const [content, window] = await page.evaluate(() => [
      document.documentElement.scrollWidth,
      innerWidth,
    ]);
    expect(content, `${width}px`).toBeLessThanOrEqual(window ?? 0);
  }
  await expectNoAxeViolations(page);
  await page.context().close();
});

test.describe('streamer-safe mode (design 8.1)', () => {
  /** What `/dashboard/dev/private` shows, as a person and as the page's source have it. */
  const PRIVATE = ['9,876.54', '987654', '43.21', '4321', 'maya.account', '4821'];
  const leaks = (html: string) => PRIVATE.filter((value) => html.includes(value));
  const toggle = (page: Page) => page.locator('[data-streamer-safe-toggle]');
  const line = (page: Page) => page.locator('[data-streamer-safe-line]');
  const held = (page: Page) => page.locator('[data-holding]');
  /** The pending amount: the cleared one counts up, and so holds its value twice. */
  const pending = (page: Page) => page.locator('[data-money]').nth(1);
  const isSaved = (creator: E2eCreator) =>
    withAdmin(async (sql) => {
      const [row] = await sql<{ on: boolean }[]>`
        SELECT streamer_safe AS on FROM dashboard_settings WHERE creator_id = ${creator.creatorId}
      `;
      return row?.on ?? false;
    });

  const openPrivate = async (browser: Browser) => {
    const creator = await newCreator();
    const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
    await page.goto('/dashboard/dev/private');
    await expect(pending(page)).toHaveText('$43.21');
    return { page, creator };
  };
  const seenLive = (page: Page, words = 'Live') =>
    page.getByRole('banner').getByText(words, { exact: true });

  test('hides every private value at once, and leaves none in the page or its source', async ({
    browser,
  }) => {
    const { page, creator } = await openPrivate(browser);
    expect(leaks(await page.content())).toEqual(PRIVATE);
    await expect(toggle(page)).toHaveAccessibleName('Streamer-safe');
    await expect(toggle(page)).toHaveAttribute('aria-pressed', 'false');
    await expect(line(page)).toHaveCount(0);

    // At once: nothing of them is left in the page before the server has even answered.
    await page.route('**/dashboard/settings/save', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.continue();
    });
    await toggle(page).click();
    await expect(toggle(page)).toHaveAccessibleName('Streamer-safe on');
    await expect(toggle(page)).toHaveAttribute('aria-pressed', 'true');
    expect(await isSaved(creator)).toBe(false);
    expect(leaks(await page.content())).toEqual([]);
    await expect(page.getByRole('img', { name: 'Amount hidden' })).toHaveCount(2);
    await expect(page.getByRole('img', { name: 'Account email hidden' })).toHaveText('••••');
    await expect(page.locator('[data-count]')).toHaveText('17');
    const drawn = await line(page).boundingBox();
    expect(drawn).toEqual({ x: 0, y: 0, width: DESKTOP.width, height: 2 });
    await expectNoAxeViolations(page);

    // From then on the server keeps them back: they are not in what it sends.
    await expect.poll(() => isSaved(creator)).toBe(true);
    const sent = await page.reload();
    expect(leaks((await sent?.text()) ?? 'nothing')).toEqual([]);
    await expect(toggle(page)).toHaveAccessibleName('Streamer-safe on');
    await expect(page.getByRole('img', { name: 'Amount hidden' })).toHaveCount(2);

    // Not live: a press turns it off, and the values come back.
    await toggle(page).click();
    await expect(pending(page)).toHaveText('$43.21');
    await expect(line(page)).toHaveCount(0);
    expect(await isSaved(creator)).toBe(false);
    await page.context().close();
  });

  test('goes on and off with s, but not while typing', async ({ browser }) => {
    const { page, creator } = await openPrivate(browser);
    await page.keyboard.press('s');
    await expect(toggle(page)).toHaveAttribute('aria-pressed', 'true');
    expect(leaks(await page.content())).toEqual([]);
    await expect.poll(() => isSaved(creator)).toBe(true);
    await page.keyboard.press('s');
    await expect(toggle(page)).toHaveAttribute('aria-pressed', 'false');

    await page.keyboard.press('Control+s');
    await expect(toggle(page)).toHaveAttribute('aria-pressed', 'false');
    await page.goto('/dashboard');
    const tag = page.getByRole('textbox', { name: 'Tag', exact: true });
    await tag.pressSequentially('shorts');
    await expect(tag).toHaveValue('shorts');
    await expect(toggle(page)).toHaveAttribute('aria-pressed', 'false');
    await page.context().close();
  });

  test('goes on by itself when they go live, and off only when held for a second', async ({
    browser,
  }) => {
    const creator = await newCreator();
    await goLive(creator);
    const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
    const sent = await page.goto('/dashboard/dev/private');
    expect(leaks((await sent?.text()) ?? 'nothing')).toEqual([]);
    await expect(toggle(page)).toHaveAccessibleName('Streamer-safe on');
    await expect(toggle(page)).toHaveAttribute('aria-pressed', 'true');
    await expect(seenLive(page)).toBeVisible();
    await expect(page.getByRole('img', { name: 'Amount hidden' })).toHaveCount(2);
    await expectNoAxeViolations(page);

    // A press, of the key or the button, only says how.
    const how = page.getByText('You’re live. Hold for 1 second to turn it off.');
    await page.keyboard.press('s');
    await expect(how.first()).toBeVisible();
    await toggle(page).click();
    await expect(held(page)).toHaveAttribute('data-holding', 'false');
    await expect(toggle(page)).toHaveAttribute('aria-pressed', 'true');

    // Held and let go early: the bar fills and drains.
    await page.keyboard.down('s');
    await expect(held(page)).toHaveAttribute('data-holding', 'true');
    await page.keyboard.up('s');
    await expect(held(page)).toHaveAttribute('data-holding', 'false');
    expect(leaks(await page.content())).toEqual([]);

    // Held for a second, by key, then by button; letting go turns nothing on again.
    await page.keyboard.down('s');
    await expect(toggle(page)).toHaveAttribute('aria-pressed', 'false');
    await page.keyboard.up('s');
    await expect(pending(page)).toHaveText('$43.21');

    await toggle(page).click();
    await expect.poll(() => isSaved(creator)).toBe(true);
    await toggle(page).hover();
    await page.mouse.down();
    await expect(toggle(page)).toHaveAttribute('aria-pressed', 'false');
    await page.mouse.up();
    await expect(pending(page)).toHaveText('$43.21');
    await expect(toggle(page)).toHaveAttribute('aria-pressed', 'false');
    expect(await isSaved(creator)).toBe(false);

    // That was their choice for this stream: another notice about it changes nothing.
    await goLive(creator);
    await page.reload();
    await expect(seenLive(page)).toBeVisible();
    await expect(pending(page)).toHaveText('$43.21');
    await page.context().close();
  });

  test('an open page hides the values within a minute of their going live', async ({ browser }) => {
    const creator = await newCreator();
    const page = await dashboardOf(browser, creator, { viewport: PHONE });
    await page.clock.install();
    await page.goto('/dashboard/dev/private');
    await expect(pending(page)).toHaveText('$43.21');
    await expect(seenLive(page)).toHaveCount(0);

    await maybeGoLive(creator);
    await aMinuteLater(page, () =>
      expect(toggle(page)).toHaveAttribute('aria-pressed', 'true', { timeout: 5_000 }),
    );
    await expect(
      page.getByText('You may be live, so streamer-safe mode is on.').first(),
    ).toBeVisible();
    // On a phone it stands right under the top bar.
    await expect(page.getByText('Maybe live', { exact: true }).last()).toBeInViewport();
    expect(leaks(await page.content())).toEqual([]);
    await expectNoAxeViolations(page);

    // Settings has a plain switch for who cannot hold a key: it asks first.
    await page.goto('/dashboard/settings');
    await page.getByRole('switch', { name: 'Streamer-safe mode' }).click();
    const sure = page.getByRole('dialog', { name: 'You may be live. Show your amounts?' });
    await sure.getByRole('button', { name: 'Show amounts' }).click();
    await expect(toggle(page)).toHaveAttribute('aria-pressed', 'false');
    await page.context().close();
  });

  test('a page opened before the stream learns that they are live', async ({ browser }) => {
    const { page, creator } = await openPrivate(browser);
    await toggle(page).click();
    await expect.poll(() => isSaved(creator)).toBe(true);
    await goLive(creator);
    await expect(seenLive(page)).toHaveCount(0);
    await toggle(page).click();
    await expect(
      page.getByText('You’re live. Hold for 1 second to turn it off.').first(),
    ).toBeVisible();
    await expect(seenLive(page)).toBeVisible();
    await expect(toggle(page)).toHaveAttribute('aria-pressed', 'true');
    expect(leaks(await page.content())).toEqual([]);
    await toggle(page).focus();
    await page.keyboard.down('Enter');
    await expect(toggle(page)).toHaveAttribute('aria-pressed', 'false');
    await page.keyboard.up('Enter');
    await page.context().close();
  });

  test('turning it on hides the values in the other tabs too', async ({ browser }) => {
    const { page } = await openPrivate(browser);
    const other = await page.context().newPage();
    await other.goto('/dashboard/dev/private', { waitUntil: 'networkidle' });
    await expect(pending(other)).toHaveText('$43.21');
    await taken(toggle(other));
    await press(toggle(page));
    await expect(toggle(other)).toHaveAttribute('aria-pressed', 'true');
    expect(leaks(await other.content())).toEqual([]);
    await page.context().close();
  });

  test('says so when it could not be saved, and stays on here', async ({ browser }) => {
    const { page } = await openPrivate(browser);
    await page.route('**/dashboard/settings/save', (route) => route.abort());
    await toggle(page).click();
    await expect(
      page.getByText('Streamer-safe is on until you leave this page.').first(),
    ).toBeVisible();
    await expect(toggle(page)).toHaveAttribute('aria-pressed', 'true');
    expect(leaks(await page.content())).toEqual([]);
    await toggle(page).click();
    await expect(page.getByText('Streamer-safe is still on.').first()).toBeVisible();
    await expect(toggle(page)).toHaveAttribute('aria-pressed', 'true');
    await page.context().close();
  });
});
