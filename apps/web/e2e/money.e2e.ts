import { expect, test, type Page } from '@playwright/test';
import { balances, seenMoney } from '@sp/db';
import { seedSale, seedTakenBack } from '@sp/db/money-fixtures';
import { formatMoney } from '@sp/ui/format';

import { expectNoAxeViolations } from './support/axe';
import { dashboardOf, newCreator, newInviter, type E2eCreator } from './support/creator';
import { withAdmin } from './support/db';
import { daysAgo, firstSales, paidSales } from './support/money';
import { press } from './support/press';
import { sideways } from './support/sideways';

/** A creator's money on their dashboard (plan 5.6, 9.4; design 7.2; Creator Terms 13). */

const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 375, height: 812 };

const figure = (page: Page, tile: string) =>
  page.locator(`[data-waiting="${tile}"], [data-sent="${tile}"]`).locator('[data-money]');
const ready = (page: Page) => page.locator('[data-balance] [data-money]').first();
/** The rows of the list, each as its cells say it. */
const rows = (page: Page) =>
  page
    .locator('[data-sale]')
    .evaluateAll((all) =>
      all.map((row) =>
        [...row.querySelectorAll('td')].map((cell) => cell.innerText.replace(/\s+/g, ' ').trim()),
      ),
    );
/** What the server has of what they last saw. */
const seen = ({ creatorId }: E2eCreator) => withAdmin((sql) => seenMoney(sql, creatorId));
/** What their browser holds of it: nothing, whatever it has shown (Cookie Notice 4.1, 4.2). */
const inTheBrowser = (page: Page) =>
  page.evaluate(async () => [
    ...[localStorage, sessionStorage].flatMap((storage) => Object.entries(storage)),
    ...(await indexedDB.databases()),
    ...(await caches.keys()),
  ]);
const sell = (creator: E2eCreator, days = 1, email?: string) =>
  withAdmin((sql) =>
    seedSale(sql, {
      ...{ code: creator.code, at: daysAgo(days) },
      ...(email ? { buyer: { email } } : {}),
    }),
  );

test('AT-36 shows where their money is and what each sale brings, and nothing about who bought', async ({
  browser,
}) => {
  const creator = await newCreator();
  await withAdmin((sql) => firstSales(sql, creator));
  const { orderId, buyerUserId } = await sell(creator, 1, 'reveal.me.4711@example.test');
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  const sent = (await (await page.goto('/dashboard/money'))?.text()) ?? '';

  await expect(ready(page)).toContainText('$0.00');
  await expect(figure(page, 'pending')).toContainText('$10.88');
  await expect(figure(page, 'held')).toHaveText('$2.48');
  await expect(figure(page, 'reserved')).toContainText('$12.70');
  await expect(page.locator('[data-holds] li')).toHaveText(
    '$2.48On hold since Aug 29, 2025: the card processor rated the payment as higher risk.',
  );
  // What was refunded stays, and what took it back has a row of its own.
  await expect(page.getByRole('table', { name: 'Your sales' })).toBeVisible();
  const list = await rows(page);
  expect(list.map(([game, , state, amount]) => [game, state, amount])).toEqual([
    ['Horror game', 'Pending', '$7.62'],
    ['SZR racing', 'Pending', '$3.26'],
    ['Horror game', 'Reserved', '$5.08'],
    ['Horror game', 'Reserved', '$7.62'],
    ['Cozy platformer', 'Held', '$2.48'],
    ['Horror game', 'Reversed', '−$7.62'],
    ['Horror game', 'Reversed', '$7.62'],
  ]);
  expect(list.slice(2).map(([, day, , , note]) => [day, note])).toEqual([
    ['Sep 16, 2025', 'Launch boost'],
    ['Sep 2, 2025', ''],
    [
      'Aug 28, 2025',
      'On hold since Aug 29, 2025: the card processor rated the payment as higher risk',
    ],
    ['Aug 24, 2025', 'The buyer got a refund'],
    ['Aug 20, 2025', 'The buyer got a refund'],
  ]);
  // What a state means is a sentence away, for the keyboard too (design 9.4).
  await page.locator('[data-sale="reserved"] [data-state-chip]').first().focus();
  await expect(page.getByRole('tooltip')).toHaveText(
    'Counts toward your first payout once it’s 30 days old and you have sales from 3 different buyers.',
  );
  await page.keyboard.press('Escape');

  // Neither the page nor what came with it says who bought, for how much, or when to the minute.
  for (const source of [sent, await page.content()]) {
    for (const secret of ['reveal', '4711', orderId, buyerUserId, '26.99', '$n2699', '25.40']) {
      expect(source).not.toContain(secret);
    }
  }
  await expectNoAxeViolations(page);
  for (const width of [PHONE.width, 320]) {
    await page.setViewportSize({ ...PHONE, width });
    expect(await sideways(page), `${width}px`).toEqual([]);
  }
  await expectNoAxeViolations(page);
  await page.context().close();
});

test('a balance below zero says how it gets even, and what was sent stays', async ({ browser }) => {
  const creator = await newInviter();
  await withAdmin((sql) => paidSales(sql, creator, ['2031-01-01', '2031-02-01']));
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await page.goto('/dashboard/money');
  await expect(ready(page)).toContainText('−$7.62');
  await expect(page.locator('[data-balance]')).toContainText(
    'We’ll take it out of your next earnings. We never take money from your bank.',
  );
  await expect(page.locator('[data-waiting="reserved"]')).toHaveCount(0);
  await expect(figure(page, 'in_payout')).toHaveText('$3.26');
  await expect(figure(page, 'paid')).toHaveText('$22.86');
  expect((await rows(page)).map(([, , state, amount, note]) => [state, amount, note])).toEqual([
    ['Cleared', '−$7.62', 'The buyer got a refund · Comes off your next payout'],
    ['In payout', '$3.26', 'In the Feb 3, 2031 batch'],
    ...Array<string[]>(3).fill([
      ...['Paid', '$7.62', 'Sent on Sep 3, 2025 · Bank reference SP-2025-09-0007'],
    ]),
  ]);

  // The order that was their own: how many, for which game, in which month, and where to object.
  const own = page.locator('[data-own-purchases]');
  await expect(own.getByRole('listitem')).toHaveText('Cozy platformerAugust 20251 order');
  await expect(own.getByRole('link')).toHaveAttribute('href', /^mailto:/);

  // What those they invited bring is one total: here, on the Invite page and on Home.
  const total = page.locator('[data-invited] [data-share]');
  await expect(total).toHaveText('Pending$2.54');
  await expectNoAxeViolations(page);
  for (const path of ['/dashboard/invite', '/dashboard']) {
    await page.goto(path);
    await expect(total).toHaveText('Pending$2.54');
    await expect(page.locator('[data-invited]')).toContainText('Signed up2');
  }
  // Home has the same figures, and the three latest rows.
  await expect(ready(page)).toContainText('−$7.62');
  await expect(page.locator('[data-sale]')).toHaveCount(3);
  await page.getByRole('link', { name: 'All your sales' }).click();
  await page.waitForURL((url) => url.pathname === '/dashboard/money');
  await page.context().close();
});

test('every figure is the ledger’s, on both pages', async ({ browser }) => {
  const creator = await newCreator();
  await withAdmin((sql) => firstSales(sql, creator));
  const truth = await withAdmin((sql) => balances(sql, creator.creatorId, new Date()));
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  for (const path of ['/dashboard/money', '/dashboard']) {
    await page.goto(path);
    await expect(ready(page)).toContainText(formatMoney(truth.clearedCents));
    await expect(figure(page, 'pending')).toContainText(formatMoney(truth.pendingCents));
    await expect(figure(page, 'held')).toHaveText(formatMoney(truth.heldCents));
    await expect(figure(page, 'reserved')).toContainText(formatMoney(truth.reservedCents));
  }
  await page.context().close();
});

test('streamer-safe mode hides every amount and reason, and the server sends none', async ({
  browser,
}) => {
  const creator = await newCreator();
  await withAdmin((sql) => firstSales(sql, creator));
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await page.goto('/dashboard/money');
  await expect(page.locator('[data-sale]')).toHaveCount(6);
  /**
   * An amount as people read it, as it travels to the browser, and why something is on hold. A
   * dollar sign and a number alone is how one part of the answer points at another.
   */
  const PRIVATE = /\$\d[\d,]*\.\d\d|\$n-?\d|higher risk/;
  /** What a payout takes is the same for everybody, and stays. */
  const theirs = (html: string) => html.replaceAll('of $25.00', '');
  expect(theirs(await page.content())).toMatch(PRIVATE);

  await press(page.locator('[data-streamer-safe-toggle]'));
  await expect(page.locator('[data-streamer-safe-line]')).toBeVisible();
  expect(theirs(await page.content())).not.toMatch(PRIVATE);
  // Four of the balance, two of the payout bar, and one a row.
  await expect(page.getByRole('img', { name: 'Amount hidden' })).toHaveCount(4 + 2 + 6);
  await expectNoAxeViolations(page);

  await expect
    .poll(() =>
      withAdmin(
        (sql) => sql`
          SELECT 1 FROM dashboard_settings WHERE creator_id = ${creator.creatorId} AND streamer_safe
        `,
      ),
    )
    .toHaveLength(1);
  for (const path of ['/dashboard/money', '/dashboard', '/dashboard/invite']) {
    const sent = (await (await page.goto(path))?.text()) ?? '$1';
    expect(theirs(sent), path).not.toMatch(PRIVATE);
  }
  // What is no amount stays: the days, the states, and that something waits for a check.
  await page.goto('/dashboard/money');
  expect((await rows(page)).at(3)).toEqual([
    ...['Cozy platformer', 'Aug 28, 2025', 'Held', '$ ••••', 'On hold since Aug 29, 2025'],
  ]);
  await page.context().close();
});

test('a figure counts up when it rose since they last saw it, on any device, and never down', async ({
  browser,
}) => {
  const creator = await newCreator();
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await page.goto('/dashboard/money');
  const pending = page.locator('[data-waiting="pending"]');
  await expect(pending.locator('[data-money="zero"]')).toContainText('$0.00');
  const lastSeen = async () => (await seen(creator)).pendingCents;
  await expect.poll(lastSeen).toBe(0n);

  // Seen as zero on the Money page, so Home counts the first sale up from there.
  const sale = await sell(creator);
  await page.goto('/dashboard');
  await expect(pending.locator('.sp-delta')).toHaveText('+$7.62');
  await expect(pending.locator('[data-money="amount"]')).toContainText('$7.62');
  await expect.poll(lastSeen).toBe(762n);
  // To another page and back again: what they have seen by now is no news on either.
  await page.getByRole('link', { name: 'All your sales' }).click();
  await page.waitForURL('**/dashboard/money');
  await expect(pending.locator('[data-money]')).toContainText('$7.62');
  await expect(pending.locator('.sp-delta')).toHaveCount(0);
  await page.goBack();
  await page.waitForURL('**/dashboard');
  await expect(pending.locator('[data-money]')).toContainText('$7.62');
  await expect(pending.locator('.sp-delta')).toHaveCount(0);
  await page.reload();
  await expect(pending.locator('[data-money]')).toContainText('$7.62');
  await expect(pending.locator('.sp-delta')).toHaveCount(0);
  expect(await inTheBrowser(page)).toEqual([]);

  // On their phone it counts up from what they saw here. An open page would show it within a minute.
  await page.goto('about:blank');
  await sell(creator);
  const phone = await dashboardOf(browser, creator, { viewport: PHONE });
  await phone.goto('/dashboard/money');
  await expect(phone.locator('[data-waiting="pending"] .sp-delta')).toHaveText('+$7.62');
  await expect.poll(lastSeen).toBe(1524n);
  expect(await inTheBrowser(phone)).toEqual([]);
  await phone.context().close();

  await withAdmin((sql) => seedTakenBack(sql, sale, 'refund', new Date()));
  await page.goto('/dashboard/money');
  await expect(pending.locator('[data-money="amount"]')).toContainText('$7.62');
  await expect(pending.locator('.sp-delta')).toHaveCount(0);
  await expect.poll(lastSeen).toBe(762n);
  await page.context().close();
});

test('what streamer-safe mode hides was not seen, and nobody else’s screen has it', async ({
  browser,
}) => {
  const creator = await newCreator();
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await page.goto('/dashboard/money');
  const pending = page.locator('[data-waiting="pending"]');
  await expect.poll(async () => (await seen(creator)).pendingCents).toBe(0n);
  await press(page.locator('[data-streamer-safe-toggle]'));
  await expect(pending.locator('[data-money="masked"]')).toBeVisible();
  await expect
    .poll(() =>
      withAdmin(
        (sql) => sql`
          SELECT FROM dashboard_settings WHERE creator_id = ${creator.creatorId} AND streamer_safe
        `,
      ),
    )
    .toHaveLength(1);

  await sell(creator);
  const sent = (await (await page.goto('/dashboard/money'))?.text()) ?? '';
  // How full the bar is stays on the screen, so that was seen.
  await expect.poll(async () => (await seen(creator)).bar).toEqual({ cleared: 0, total: 30 });
  expect((await seen(creator)).pendingCents).toBe(0n);
  // Nor does the page bring along what the hidden amounts would count up from.
  expect(sent).not.toMatch(/\$n-?\d/);

  // Once it is off, the sale is news.
  await press(page.locator('[data-streamer-safe-toggle]'));
  await expect(pending.locator('.sp-delta')).toHaveText('+$7.62');
  await expect.poll(async () => (await seen(creator)).pendingCents).toBe(762n);
  expect(await inTheBrowser(page)).toEqual([]);
  await page.context().close();
});

test('the list has twenty rows a page', async ({ browser }) => {
  const creator = await newCreator();
  await withAdmin(async (sql) => {
    for (let days = 1; days <= 22; days += 1) {
      await seedSale(sql, { code: creator.code, at: daysAgo(days) });
    }
  });
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await page.goto('/dashboard/money');
  const list = page.locator('[data-sale]');
  const pages = page.getByRole('navigation', { name: 'Pages' });
  await expect(list).toHaveCount(20);
  await expect(pages.getByRole('link')).toHaveText(['Older']);
  await pages.getByRole('link', { name: 'Older' }).click();
  await expect(list).toHaveCount(2);
  await expect(pages.getByRole('link')).toHaveText(['Newer']);
  await page.goto('/dashboard/money?page=9');
  await expect(page.getByText('Nothing older.')).toBeVisible();
  // The balance is the same on every page of the list.
  await expect(figure(page, 'pending')).toContainText('$99.06');
  await page.context().close();
});

test('while the books are read or cannot be, the page says so', async ({ browser }) => {
  const page = await dashboardOf(browser, await newCreator(), { viewport: DESKTOP });
  await page.goto('/dashboard/money/dev');
  await expect(page.locator('[data-money-loading]')).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('[data-skeleton]').first()).toBeVisible();
  await expectNoAxeViolations(page);
  await page.goto('/dashboard/money/dev?fail');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Money');
  await expect(page.getByRole('main').getByRole('alert')).toHaveText(
    'We couldn’t load your sales. Nothing happened to your money.',
  );
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
  await expectNoAxeViolations(page);
  await page.context().close();
});

test.describe('the payout bar (plan 9.10, design 7.2)', () => {
  // In the page itself: while it streams in, the part that waits to be put there is a second, hidden one.
  const bar = (page: Page) => page.locator('#main [data-payout-bar]');
  const part = (page: Page, name: string) => bar(page).locator(`[data-bar="${name}"]`);
  /** What of the bar has moved since the page opened, and between which sizes. */
  const played = (page: Page) =>
    page.evaluate(() => (window as unknown as { played: [string, string][] }).played);

  /** Opens a page, and waits until the server has what they see of the bar: cleared, and in all. */
  async function watched(
    page: Page,
    creator: E2eCreator,
    path: string,
    sees: readonly [cleared: number, total: number],
  ): Promise<void> {
    await page.goto(path);
    await expect(bar(page)).toBeVisible();
    const [cleared, total] = sees;
    await expect.poll(async () => (await seen(creator)).bar).toEqual({ cleared, total });
    expect(await inTheBrowser(page)).toEqual([]);
  }
  const watch = (page: Page) =>
    page.addInitScript(() => {
      const list: [string, string][] = [];
      Object.assign(window, { played: list });
      const { animate } = Element.prototype;
      Element.prototype.animate = function (this: Element, ...given) {
        const name = this.getAttribute('data-bar');
        if (name) list.push([name, JSON.stringify(given[0])]);
        return animate.apply(this, given);
      };
    });

  test('says how many more sales it takes, and what is on hold', async ({ browser }) => {
    const creator = await newCreator();
    const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
    await page.goto('/dashboard/money');
    await expect(bar(page)).toContainText('Your first sale starts this bar.');
    await expect(bar(page)).toContainText('$0.00 of $25.00');
    await expect(part(page, 'cleared')).toHaveCount(0);
    await expect(bar(page).getByRole('link')).toHaveCount(0);

    await withAdmin((sql) => firstSales(sql, creator));
    for (const path of ['/dashboard/money', '/dashboard']) {
      await page.goto(path);
      // $15.96 of it, at $3.26 for a sale of the game they sold last.
      await expect(bar(page)).toContainText('3 more SZR racing sales to your payout');
      await expect(bar(page)).toContainText('$15.96 of $25.00 · 2 of 3 different buyers');
      await expect(part(page, 'cleared')).toHaveAttribute('width', '50%');
      await expect(part(page, 'pending')).toHaveAttribute('width', '63%');
      await expect(bar(page).getByRole('link', { name: 'Add bank details' })).toHaveAttribute(
        'href',
        '/dashboard/settings/payout-details',
      );
      await expectNoAxeViolations(page);
    }
    // From Home to why it is on hold.
    await expect(page.locator('[data-holds]')).toHaveCount(0);
    await expect(bar(page)).toContainText('$2.48 is on hold.');
    await bar(page).getByRole('link', { name: 'See why' }).click();
    await page.waitForURL((url) => url.pathname === '/dashboard/money' && url.hash === '#on-hold');
    await expect(page.locator('[data-holds]')).toBeInViewport();

    for (const width of [PHONE.width, 320]) {
      await page.setViewportSize({ ...PHONE, width });
      expect(await sideways(page), `${width}px`).toEqual([]);
    }
    // For their viewers: how full it is and how many sales it takes, and no amount.
    await press(page.locator('[data-streamer-safe-toggle]'));
    await expect(bar(page)).toContainText('3 more SZR racing sales to your payout');
    await expect(bar(page)).toContainText('$ •••• of $25.00');
    await expect(part(page, 'pending')).toHaveAttribute('width', '63%');
    await page.context().close();
  });

  test('grows from what they last saw, and its mark pulses when it is reached', async ({
    browser,
  }) => {
    const creator = await newCreator();
    const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
    await watch(page);
    await sell(creator, 40);
    await watched(page, creator, '/dashboard', [30, 30]);
    // Seen for the first time: nothing to grow from.
    expect(await played(page)).toEqual([]);

    await sell(creator, 2);
    await watched(page, creator, '/dashboard/money', [30, 60]);
    await expect(part(page, 'pending')).toHaveAttribute('width', '60%');
    await expect
      .poll(() => played(page))
      .toEqual([['pending', '[{"transform":"scaleX(0.5)"},{"transform":"scaleX(1)"}]']]);
    // The same as last time: it stands still.
    await watched(page, creator, '/dashboard', [30, 60]);
    expect(await played(page)).toEqual([]);

    // Two more, and $25 is there: once it has grown, the mark pulses.
    const back = [await sell(creator, 41), await sell(creator, 42)];
    await watched(page, creator, '/dashboard/money', [91, 121]);
    await expect
      .poll(async () => (await played(page)).map(([name]) => name))
      .toEqual([...['cleared', 'pending', 'mark']]);
    // It never moves back.
    for (const sale of back) {
      await withAdmin((sql) => seedTakenBack(sql, sale, 'refund', new Date()));
    }
    await watched(page, creator, '/dashboard/money', [30, 60]);
    await expect(part(page, 'pending')).toHaveAttribute('width', '60%');
    expect(await played(page)).toEqual([]);

    // With less motion it is simply there.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    for (const days of [43, 44]) await sell(creator, days);
    await watched(page, creator, '/dashboard/money', [91, 121]);
    await expect(part(page, 'mark')).toHaveAttribute('x', '82.6%');
    expect(await played(page)).toEqual([]);
    await page.context().close();
  });
});
