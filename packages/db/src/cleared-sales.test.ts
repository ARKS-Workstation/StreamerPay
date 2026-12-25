import { describe, expect, it } from 'vitest';

import { boostSale } from './boost';
import { clearSales } from './clearing';
import { recordActivation } from './creator-activation';
import type { OrderToSeed, SeededOrder, SeededStreamer } from './fixtures';
import { placeHold, releaseHold } from './holds';
import type { HoldReason } from './schema/ledger';
import { atOnce } from './test-helpers';
import { useSales } from './test-sales';

describe('a sale that clears (plan 5.3, Creator Terms 10 and 11)', () => {
  const sales = useSales();

  const clear = (options?: Parameters<typeof clearSales>[2]) =>
    clearSales(sales.app, sales.now, options);
  const run = async () => {
    const { cleared, boosted, failed } = await clear();
    return [cleared, boosted, failed.length];
  };
  /** The boost of an order: what the streamer got on top. Null without one. */
  const boostOf = async (order: SeededOrder) => {
    const boost = (await sales.groups(order)).find(({ kind }) => kind === 'boost');
    return boost?.lines[0]?.[2] ?? null;
  };
  const clearedAt = async ({ orderId }: SeededOrder) => {
    const [row] = await sales.sql<{ at: Date | null }[]>`
      SELECT cleared_at AS at FROM orders WHERE id = ${orderId}
    `;
    return row?.at ?? null;
  };
  /** Sales of a streamer, a minute apart, each to somebody else unless said. */
  const sell = async ({ code }: SeededStreamer, count: number, wanted: OrderToSeed = {}) => {
    const orders: SeededOrder[] = [];
    for (let i = 0; i < count; i += 1) {
      orders.push(await sales.sale({ code, ...wanted }));
      sales.now = new Date(sales.now.getTime() + 60_000);
    }
    return orders;
  };
  const hold = (
    order: SeededOrder,
    reason: HoldReason,
    subject: Parameters<typeof placeHold>[1] = { orderId: order.orderId },
    change = placeHold,
  ) =>
    sales.app.begin((tx) => change(tx, subject, { reason, actor: 'system:test', now: sales.now }));

  it('AT-04 only the first 5 from different buyers get the boost, and the same buyer twice gets one', async () => {
    const maya = await sales.streamer();
    const [first, second] = await sell(maya, 2);
    if (!first || !second) throw new Error('two sales');
    // The first buyer comes back for another game.
    const again = await sell(maya, 1, { game: 'cozy', buyer: { userId: first.buyerUserId } });
    const others = await sell(maya, 4);
    sales.later(13);
    expect(await run()).toEqual([0, 0, 0]);
    sales.later(1);
    expect(await run()).toEqual([7, 5, 0]);
    const boosts = await Promise.all([first, second, ...again, ...others].map(boostOf));
    expect(boosts).toEqual([508, 508, null, 508, 508, 508, null]);
    // The plan's table: 50% of $25.40, out of the publisher's share, and theirs at once.
    const publisher = await sales.publisher(first);
    expect((await sales.groups(first)).at(-1)).toEqual({
      ...{ key: `boost:${first.orderId}`, kind: 'boost' },
      lines: [
        ['boost', maya.creatorId, 508],
        ['publisher_share', publisher, -508],
      ],
    });
    expect(await sales.sums(first)).toMatchObject({ [maya.creatorId]: 1270, [publisher]: 1143 });
    const [line] = await sales.sql<{ at: Date }[]>`
      SELECT available_at AS at FROM ledger_entries
      WHERE order_id = ${first.orderId} AND line = 'boost'
    `;
    expect(line?.at).toEqual(sales.now);

    // They are used for good, and the sales are not looked at again.
    const at = sales.now;
    sales.later(1);
    expect(await run()).toEqual([0, 0, 0]);
    expect(await clearedAt(first)).toEqual(at);
  });

  it('AT-05 a race of clearing workers makes no sixth boost', async () => {
    const maya = await sales.streamer();
    await sell(maya, 4);
    sales.later(14);
    expect(await run()).toEqual([4, 4, 0]);
    const orders = await sell(maya, 3);
    sales.later(14);
    const runs = await atOnce(
      sales.sql,
      (tx) => tx`SELECT FROM creators WHERE id = ${maya.creatorId} FOR UPDATE`,
      [1, 2, 3, 4].map(() => () => clear()),
    );
    expect(runs.reduce((sum, { cleared }) => sum + cleared, 0)).toBe(3);
    expect(runs.reduce((sum, { boosted }) => sum + boosted, 0)).toBe(1);
    expect(runs.flatMap(({ failed }) => failed)).toEqual([]);
    expect((await Promise.all(orders.map(boostOf))).filter(Boolean)).toEqual([508]);
    const slots = await sales.sql<{ slot: number }[]>`
      SELECT slot FROM creator_boosts WHERE creator_id = ${maya.creatorId} ORDER BY slot
    `;
    expect(slots.map(({ slot }) => slot)).toEqual([1, 2, 3, 4, 5]);
  });

  it('AT-05 nor do two of their sales that clear at the very same moment', async () => {
    const maya = await sales.streamer();
    await sell(maya, 4);
    sales.later(14);
    await run();
    const last = await sell(maya, 2);
    const boosted = await atOnce(
      sales.sql,
      (tx) => tx`SELECT FROM creators WHERE id = ${maya.creatorId} FOR UPDATE`,
      last.map(
        ({ orderId }) =>
          () =>
            sales.app.begin((tx) =>
              boostSale(tx, { orderId, creatorId: maya.creatorId, now: sales.now }),
            ),
      ),
    );
    expect(boosted.sort()).toEqual([false, true]);
    sales.later(14);
    expect(await run()).toEqual([2, 0, 0]);
  });

  it('uses up boosts in the order they clear, not in the order they were made', async () => {
    const maya = await sales.streamer();
    const windows = (days: number) => ({ terms: { boostSales: 1, refundWindowDays: days } });
    const [slow] = await sell(maya, 1, windows(30));
    const [held] = await sell(maya, 1, windows(14));
    const [quick] = await sell(maya, 1, windows(14));
    if (!slow || !held || !quick) throw new Error('three sales');
    await hold(held, 'fraud_review');
    sales.later(15);
    await hold(held, 'fraud_review', { orderId: held.orderId }, releaseHold);
    sales.later(16);
    // Nobody looked for a month: all three are due, and `quick` had cleared first.
    expect(await run()).toEqual([3, 1, 0]);
    expect(await Promise.all([slow, held, quick].map(boostOf))).toEqual([null, null, 508]);
  });

  it.each([
    ['the same account', (first: SeededOrder) => ({ buyer: { userId: first.buyerUserId } })],
    ['the same card', () => ({ cardFingerprint: 'fpSame' })],
    ['the same device', () => ({ deviceHash: 'd'.repeat(64) })],
  ])('takes %s for the same buyer (P30)', async (_name, same) => {
    const maya = await sales.streamer();
    const traits = { cardFingerprint: 'fpSame', deviceHash: 'd'.repeat(64) };
    const [first] = await sell(maya, 1, traits);
    if (!first) throw new Error('a sale');
    const [second] = await sell(maya, 1, { game: 'cozy', ...same(first) });
    const [other] = await sell(maya, 1);
    sales.later(14);
    expect(await run()).toEqual([3, 2, 0]);
    expect(second && (await boostOf(second))).toBeNull();
    expect(other && (await boostOf(other))).toBe(508);
  });

  it('pays half to the cent, where 30% and 20% apart would miss it', async () => {
    const maya = await sales.streamer();
    // $8.99, less 98 cents: 30% of $8.01 is $2.40 and 20% is $1.60, but half of it is $4.01.
    const order = await sales.sale({ code: maya.code, game: 'cozy', fee: 98n });
    expect((await sales.sums(order))[maya.creatorId]).toBe(240);
    sales.later(14);
    expect(await run()).toEqual([1, 1, 0]);
    expect((await sales.sums(order))[maya.creatorId]).toBe(401);
  });

  it('pays the half that was promised, whatever the terms were lowered to since (29.5)', async () => {
    const maya = await sales.streamer();
    const lowered = {
      ...{ creator_bps: 2_500n, platform_bps: 500n, referral_bps: 500n },
      boost_creator_bps: 4_000n,
    };
    const [order] = await sell(maya, 1, { terms: { rates: lowered } });
    if (!order) throw new Error('a sale');
    sales.later(14);
    await run();
    // 25% of $25.40 is $6.35, and with the boost it is half.
    expect((await sales.sums(order))[maya.creatorId]).toBe(1270);
  });

  describe('waits, or never comes,', () => {
    it('for a sale that was given back: it never uses a boost', async () => {
      const maya = await sales.streamer();
      const [gone, next] = await sell(maya, 2, { terms: { boostSales: 1 } });
      if (!gone || !next) throw new Error('two sales');
      await sales.refundAll(gone);
      await sales.sql`UPDATE orders SET status = 'refunded' WHERE id = ${gone.orderId}`;
      sales.later(14);
      expect(await run()).toEqual([1, 1, 0]);
      expect(await clearedAt(gone)).toBeNull();
      expect(await boostOf(next)).toBe(508);
    });

    it('while its money is on its way back, disputed or asked about, and clears when that ends', async () => {
      const maya = await sales.streamer();
      const [refunded, disputed, asked] = await sell(maya, 3);
      if (!refunded || !disputed || !asked) throw new Error('three sales');
      const refund = await sales.refund(refunded, { status: 'pending' });
      const inquiry = { status: 'warning_needs_response', taken: false };
      const ids = [await sales.dispute(disputed), await sales.dispute(asked, inquiry)];
      await sales.settle(disputed);
      await sales.sql`UPDATE orders SET status = 'disputed' WHERE id = ${disputed.orderId}`;
      sales.later(14);
      expect(await run()).toEqual([0, 0, 0]);

      sales.later(30);
      await sales.sentBack(refund, 'canceled');
      await sales.dispute(asked, { id: ids[1] ?? '', status: 'warning_closed', taken: false });
      // The bank has decided for us, and we wait for the money.
      await sales.dispute(disputed, { id: ids[0] ?? '', status: 'won' });
      await sales.sql`UPDATE orders SET status = 'paid' WHERE id = ${disputed.orderId}`;
      expect(await run()).toEqual([2, 2, 0]);
      await sales.dispute(disputed, { id: ids[0] ?? '', status: 'won', taken: false });
      await sales.settle(disputed);
      expect(await run()).toEqual([1, 1, 0]);
    });

    it('for a payment with a stolen card, whatever the bank says of the refund', async () => {
      const maya = await sales.streamer();
      const [order] = await sell(maya, 1);
      await sales.sql`
        UPDATE orders SET fraud_warned_at = ${sales.now} WHERE id = ${order?.orderId ?? ''}
      `;
      sales.later(30);
      expect(await run()).toEqual([0, 0, 0]);
    });

    it('while it is held, and with a part refunded it clears without a boost', async () => {
      const maya = await sales.streamer();
      const [order] = await sell(maya, 1);
      if (!order) throw new Error('a sale');
      await sales.refund(order, { cents: 500n });
      await sales.settle(order);
      await sales.sql`UPDATE orders SET status = 'partially_refunded' WHERE id = ${order.orderId}`;
      sales.later(14);
      expect(await run()).toEqual([0, 0, 0]);
      // A founder has worked it out (M5.3).
      await hold(order, 'partial_refund', { orderId: order.orderId }, releaseHold);
      expect(await run()).toEqual([1, 0, 0]);
      expect(await boostOf(order)).toBeNull();
    });

    it('only for holds that are about the sale, or a fraud check of its streamer', async () => {
      const maya = await sales.streamer();
      const [order] = await sell(maya, 1);
      if (!order) throw new Error('a sale');
      const { creatorId } = maya;
      const [line] = await sales.sql<{ id: string }[]>`
        SELECT id FROM ledger_entries WHERE order_id = ${order.orderId} AND line = 'commission'
      `;
      sales.later(14);
      const subjects = [
        { orderId: order.orderId },
        { orderId: order.orderId, creatorId },
        { entryId: line?.id ?? '' },
        { creatorId },
      ];
      for (const subject of subjects) {
        await hold(order, 'fraud_review', subject);
        expect(await run()).toEqual([0, 0, 0]);
        await hold(order, 'fraud_review', subject, releaseHold);
      }
      // These hold a payout, not a sale.
      for (const reason of ['bank_change', 'dispute_rate', 'suspension'] as const) {
        await hold(order, reason, { creatorId });
      }
      expect(await run()).toEqual([1, 1, 0]);
    });

    it('for what earns no streamer anything', async () => {
      const maya = await sales.streamer();
      const orders = [
        await sales.sale({ code: maya.code, buyer: { userId: maya.userId } }),
        await sales.sale(),
        await sales.paid({ code: maya.code, attribution: 'credited' }),
      ];
      sales.later(60);
      expect(await run()).toEqual([0, 0, 0]);
      expect(await Promise.all(orders.map(clearedAt))).toEqual([null, null, null]);
    });
  });

  it('is decided once: a boost that was reversed stays used, and one that comes back is there again', async () => {
    const maya = await sales.streamer();
    const [first, second] = await sell(maya, 2, { terms: { boostSales: 1 } });
    if (!first || !second) throw new Error('two sales');
    sales.later(14);
    expect(await run()).toEqual([2, 1, 0]);
    const refund = await sales.refund(first);
    await sales.settle(first);
    expect((await sales.sums(first))[maya.creatorId]).toBe(0);
    expect(await run()).toEqual([0, 0, 0]);
    expect(await boostOf(second)).toBeNull();
    await sales.sentBack(refund);
    await sales.settle(first);
    expect((await sales.sums(first))[maya.creatorId]).toBe(1270);
  });

  it('goes on until none is due, also past one that goes wrong, which is tried again', async () => {
    const maya = await sales.streamer();
    const orders = await sell(maya, 5);
    const broken = orders[1]?.orderId ?? '';
    const [kept] = await sales.sql<{ snapshot: never }[]>`
      SELECT snapshot FROM orders WHERE id = ${broken}
    `;
    await sales.sql`UPDATE orders SET snapshot = '{}' WHERE id = ${broken}`;
    sales.later(14);
    const { cleared, boosted, failed } = await clear({ lot: 2 });
    expect([cleared, boosted, failed.map(({ orderId }) => orderId)]).toEqual([4, 4, [broken]]);
    await sales.sql`
      UPDATE orders SET snapshot = ${sales.sql.json(kept?.snapshot ?? {})} WHERE id = ${broken}
    `;
    expect(await run()).toEqual([1, 1, 0]);
  });

  it('stops when it is told to, and leaves the rest to the next run', async () => {
    const maya = await sales.streamer();
    await sell(maya, 2);
    sales.later(14);
    const stop = new AbortController();
    stop.abort();
    expect(await clear({ signal: stop.signal })).toMatchObject({ cleared: 0, failed: [] });
    expect(await run()).toEqual([2, 2, 0]);
  });

  describe('the first of a streamer (11.7 S5, 9.2, Creator Terms 5.5)', () => {
    const streamerOf = async ({ creatorId }: SeededStreamer) => {
      const [row] = await sales.sql<{ tier: string; events: Date[] | null }[]>`
        SELECT tier, (
          SELECT array_agg(occurred_at) FROM funnel_events
          WHERE subject_id = c.id AND event = 'creator.first_sale_cleared'
        ) AS events
        FROM creators c WHERE id = ${creatorId}
      `;
      return [row?.tier, row?.events ?? []];
    };
    const activate = ({ creatorId }: SeededStreamer) =>
      sales.app.begin((tx) => recordActivation(tx, { creatorId, at: sales.now, source: 'a test' }));

    it('is a stage of the funnel, once', async () => {
      const maya = await sales.streamer();
      await sell(maya, 1);
      sales.later(14);
      expect(await clear()).toMatchObject({ cleared: 1, raised: 0 });
      const at = sales.now;
      expect(await streamerOf(maya)).toEqual(['limited', [at]]);
      await sell(maya, 1);
      sales.later(14);
      await run();
      expect(await streamerOf(maya)).toEqual(['limited', [at]]);
    });

    it('brings them to the full tier once they are active too, whichever comes second', async () => {
      const [active, later] = [await sales.streamer(), await sales.streamer()];
      await activate(active);
      expect(await streamerOf(active)).toMatchObject(['limited', []]);
      await sell(active, 1);
      await sell(later, 1);
      sales.later(14);
      expect(await clear()).toMatchObject({ cleared: 2, raised: 1 });
      expect((await streamerOf(active))[0]).toBe('full');
      expect((await streamerOf(later))[0]).toBe('limited');
      await activate(later);
      expect((await streamerOf(later))[0]).toBe('full');
    });

    it('brings nobody there who looks like a fraud, is suspended or has gone', async () => {
      const flagged = await sales.streamer();
      const theirCode = await sales.streamer();
      const suspended = await sales.streamer();
      const closed = await sales.streamer();
      for (const one of [flagged, theirCode, suspended, closed]) {
        await activate(one);
        await sell(one, 1);
      }
      await sales.sql`
        INSERT INTO founder_queue_items (kind, subject, evidence)
        SELECT 'fraud_flag', subject, '{"summary": "Odd", "facts": []}' FROM (
          SELECT 'creator:' || ${flagged.creatorId}
          UNION SELECT 'code:' || id FROM creator_codes WHERE creator_id = ${theirCode.creatorId}
        ) AS flags (subject)
      `;
      for (const [one, status] of [
        [suspended, 'suspended'],
        [closed, 'closed'],
      ] as const) {
        await sales.sql`UPDATE creators SET status = ${status} WHERE id = ${one.creatorId}`;
      }
      sales.later(14);
      // Their sales clear all the same, and get their boost.
      expect(await clear()).toMatchObject({ cleared: 4, boosted: 4, raised: 0 });
      expect((await streamerOf(flagged))[0]).toBe('limited');
      expect((await streamerOf(theirCode))[0]).toBe('limited');
      expect((await streamerOf(suspended))[0]).toBe('limited');
      expect(await streamerOf(closed)).toEqual(['limited', []]);
    });
  });
});
