import { beforeEach, describe, expect, it } from 'vitest';

import { badgeEvents } from './badge';
import type { SeededOrder, SeededStreamer } from './fixtures';
import { overlayState, saveOverlaySettings } from './overlay';
import { codeRefunds } from './refund-rate';
import { useSales } from './test-sales';

/** Alerts are off for a code with too many refunds (plan 13, P28, T54; Creator Terms 21.3). */
describe('the share of refunds of a code', () => {
  const sales = useSales();
  let maya: SeededStreamer;
  let first: SeededOrder;

  beforeEach(async () => {
    sales.later(400);
    maya = await sales.streamer();
    first = await sales.sale({ code: maya.code });
  });

  /** The sales that may show, the ones that are counted and never shown apart from them. */
  const events = async () => {
    const [row] = await sales.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM sale_events WHERE creator_id = ${maya.creatorId} AND NOT silent
    `;
    return row?.n;
  };
  /** How many alerts another sale with the code gives. */
  const alertsOfOneMore = async (code = maya.code) => {
    const before = (await events()) ?? 0;
    const order = await sales.sale({ code });
    expect(await sales.sums(order)).toMatchObject({ [maya.creatorId]: 762 });
    return ((await events()) ?? 0) - before;
  };
  const daysAgo = (days: number) => ({
    paid_at: new Date(sales.now.getTime() - days * 86_400_000).toISOString(),
  });
  const refunded = { status: 'refunded' };

  it('more than 15% of at least 20 orders: the sale counts, and shows nowhere', async () => {
    expect(await events()).toBe(1);
    // 4 of 19, and the next is the 20th: 20%.
    await sales.like(first, 14);
    await sales.like(first, 4, refunded);
    expect(await codeRefunds(sales.app, maya.creatorId, sales.now)).toEqual([
      { code: maya.code, orders: 19, refunded: 4, alertsOff: false },
    ]);
    expect(await alertsOfOneMore()).toBe(0);
    expect(await codeRefunds(sales.app, maya.creatorId, sales.now)).toEqual([
      { code: maya.code, orders: 20, refunded: 4, alertsOff: true },
    ]);
    // Six more, and with the next it is 4 of 27: they are back.
    await sales.like(first, 6);
    expect(await alertsOfOneMore()).toBe(1);
  });

  it('counts those sales on the overlay all the same, and never shows one of them', async () => {
    const [copy] = await sales.sql<{ id: string }[]>`
      INSERT INTO entitlements (user_id, game_id, kind)
      SELECT ${maya.userId}, id, 'creator' FROM games WHERE slug = 'horror' RETURNING id
    `;
    const shown = async () => {
      const { events: alerts, last } = await overlayState(sales.app, maya.creatorId, sales.now);
      const badge = await badgeEvents(sales.app, copy?.id ?? '', 0);
      expect(badge.last).toBe(last);
      return [last, alerts.map(({ number }) => number), badge.events.map(({ number }) => number)];
    };
    const counters = async () => {
      const values = [];
      for (const counter of ['stream', 'today', 'all_time'] as const) {
        await saveOverlaySettings(sales.app, maya.creatorId, { counter }, sales.now);
        values.push((await overlayState(sales.app, maya.creatorId, sales.now)).counter?.value);
      }
      return values;
    };
    // Twenty orders that went back, and whose sales they were is left open, so that no counter has them.
    const others = await sales.like(first, 20, { ...refunded, attribution: null });
    expect(await shown()).toEqual([1, [1], [1]]);
    for (let i = 0; i < 2; i += 1) expect(await alertsOfOneMore()).toBe(0);
    expect(await shown()).toEqual([3, [1], [1]]);
    expect(await counters()).toEqual([3, 3, 3]);
    // They are back with the next sale, and what came before it never shows.
    await sales.sql`UPDATE orders SET status = 'paid' WHERE id = ANY (${others}::uuid[])`;
    expect(await alertsOfOneMore()).toBe(1);
    expect(await shown()).toEqual([4, [1, 4], [1, 4]]);
    expect(await counters()).toEqual([4, 4, 4]);
  });

  it('exactly 15% is not more than that, and a part that went back is no refund', async () => {
    await sales.like(first, 14);
    await sales.like(first, 1, { status: 'partially_refunded' });
    await sales.like(first, 3, refunded);
    expect(await alertsOfOneMore()).toBe(1);
  });

  it('counts the last 30 days, and the last 20 orders if there were fewer in them', async () => {
    // Of the last 30 days there are 41 with the next one, and 6 of them were refunded.
    await sales.like(first, 6, { ...refunded, ...daysAgo(29) });
    await sales.like(first, 33, daysAgo(20));
    await sales.like(first, 20, { ...refunded, ...daysAgo(31) });
    expect(await alertsOfOneMore()).toBe(1);
    await sales.like(first, 1, refunded);
    expect(await alertsOfOneMore()).toBe(0);
  });

  it('goes back as far as it takes for 20 orders', async () => {
    await sales.like(first, 14, daysAgo(200));
    await sales.like(first, 4, { ...refunded, ...daysAgo(250) });
    // The four are among the last 20, however old they are.
    expect(await alertsOfOneMore()).toBe(0);
    await sales.like(first, 3, daysAgo(100));
    // Now three of them are not.
    expect(await alertsOfOneMore()).toBe(1);
  });

  it('a payment too many, which went back by itself, counts neither way', async () => {
    await sales.like(first, 14);
    const twice = await sales.like(first, 4, refunded);
    await sales.sql`
      INSERT INTO refunds (order_id, amount_cents, path, reason, status)
      SELECT id, total_cents, 'automatic', 'paid_twice', 'succeeded'
      FROM orders WHERE id = ANY (${twice}::uuid[])
    `;
    expect(await codeRefunds(sales.app, maya.creatorId, sales.now)).toEqual([
      { code: maya.code, orders: 15, refunded: 0, alertsOff: false },
    ]);
    // Of an order that stands, a second payment went back: that one counts like any other.
    await sales.sql`
      INSERT INTO second_payments (payment_intent_id, order_id, charge_id, paid_at, total_cents, tax_cents)
      VALUES ('pi_too_many', ${first.orderId}, 'ch_too_many', ${sales.now}, 2699, 0)
    `;
    await sales.sql`
      INSERT INTO refunds (order_id, second_payment_id, amount_cents, path, reason, status)
      VALUES (${first.orderId}, 'pi_too_many', 2699, 'automatic', 'paid_twice', 'succeeded')
    `;
    expect(await codeRefunds(sales.app, maya.creatorId, sales.now)).toMatchObject([{ orders: 15 }]);
    expect(await alertsOfOneMore()).toBe(1);
  });

  it('is about one code: another of the same streamer goes on', async () => {
    await sales.like(first, 10);
    await sales.like(first, 10, refunded);
    expect(await alertsOfOneMore()).toBe(0);
    const code = `${maya.code}2`;
    await sales.sql`
      INSERT INTO creator_codes (creator_id, code, is_primary)
      VALUES (${maya.creatorId}, ${code}, false)
    `;
    expect(await alertsOfOneMore(code)).toBe(1);
    const both = await codeRefunds(sales.app, maya.creatorId, sales.now);
    expect(both.map(({ code: one, alertsOff }) => [one, alertsOff])).toEqual([
      [maya.code, true],
      [code, false],
    ]);
  });
});
