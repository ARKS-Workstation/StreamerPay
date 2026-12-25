import { generateKeyEntry, parseKeyring } from '@sp/domain';
import { describe, expect, it } from 'vitest';

import { balances } from './balances';
import type { SeededOrder } from './fixtures';
import { liveEvidence } from './founder-queue';
import { placeHold } from './holds';
import { atOnce } from './test-helpers';
import { useSales } from './test-sales';

const SEALING = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');

describe('AT-06 a part of the money goes back (P4)', () => {
  const sales = useSales();

  const holds = async ({ orderId }: SeededOrder) =>
    (
      await sales.sql<{ action: string; reason: string; actor: string }[]>`
        SELECT action, reason, actor FROM hold_events WHERE order_id = ${orderId}
        ORDER BY created_at, id
      `
    ).map(({ action, reason, actor }) => `${action} ${reason} ${actor}`);
  const PLACED = 'place partial_refund system:settlement';
  const RELEASED = 'release partial_refund system:settlement';
  const items = ({ orderId }: SeededOrder) => sales.sql`
    SELECT subject, evidence, status FROM founder_queue_items
    WHERE kind = 'partial_refund' AND evidence ->> 'order_id' = ${orderId} ORDER BY created_at, id
  `;
  /** What a founder who opens the item about a part reads first. */
  const since = async (stripeId: string) => {
    const item = { kind: 'partial_refund', subject: `stripe:${stripeId}` } as const;
    const [first] = await liveEvidence({ sql: sales.app, sealing: SEALING }, item);
    return first?.text ?? null;
  };
  /** What a streamer has pending, free of any hold, and held, and what for. */
  const money = async (creatorId: string) => {
    const has = await balances(sales.app, creatorId, sales.now);
    // Before somebody's first payout, what has cleared is reserved for it (T25).
    const free = has.clearedCents + has.reservedCents;
    return [has.pendingCents, free, has.heldCents, has.holds.map(({ reason }) => reason)];
  };

  it('posts nothing, holds what everybody earns on the order, and brings it to the founders', async () => {
    const bo = await sales.streamer();
    const maya = await sales.streamer(bo);
    const order = await sales.sale({ code: maya.code });
    const other = await sales.sale({ code: maya.code });
    const posted = await sales.groups(order);
    const { stripeId } = await sales.refund(order, { cents: 1000n });
    expect(await sales.settle(order)).toEqual({
      ...{ attributed: null, sale: null, moved: null, held: true, settled: true },
    });
    expect(await sales.groups(order)).toEqual(posted);
    expect(await holds(order)).toEqual([PLACED]);
    expect(await items(order)).toEqual([
      {
        ...{ subject: `stripe:${stripeId}`, status: 'open' },
        evidence: {
          ...{ order_id: order.orderId, cause: 'refund', amount_cents: 1000, total_cents: 2699 },
        },
      },
    ]);
    // The window is over: this order waits for a founder, and the streamer's other one does not.
    sales.later(15);
    expect(await money(maya.creatorId)).toEqual([0n, 762n, 762n, ['partial_refund']]);
    expect(await holds(other)).toEqual([]);

    // Hearing of it again changes nothing.
    expect(await sales.settle(order)).toMatchObject({ held: null });
    expect([await holds(order), (await items(order)).length]).toEqual([[PLACED], 1]);
  });

  it('does it once, however many hear of it at the same moment', async () => {
    const order = await sales.sale();
    await sales.refund(order, { cents: 1n });
    const settled = await atOnce(
      sales.sql,
      (tx) => tx`SELECT FROM orders WHERE id = ${order.orderId} FOR UPDATE`,
      [1, 2, 3, 4].map(() => () => sales.settle(order)),
    );
    expect(settled.map(({ held }) => held).filter((held) => held !== null)).toEqual([true]);
    expect([await holds(order), (await items(order)).length]).toEqual([[PLACED], 1]);
  });

  it('holds it from the moment that the part is on its way, also before the sale is posted', async () => {
    const { code } = await sales.streamer();
    const order = await sales.paid({ code });
    await sales.refund(order, { cents: 1000n, status: 'pending' });
    expect(await sales.settle(order)).toMatchObject({ sale: 'waits_for_fee', held: true });
    expect(await sales.settle(order, 159n)).toMatchObject({ sale: 'posted', held: null });
    expect(await holds(order)).toEqual([PLACED]);
  });

  it('holds it while all of the money is on its way too, and until it is there or came back', async () => {
    const [bo, WAY] = [await sales.streamer(), 'refund_pending system:settlement'];
    const { code, creatorId } = await sales.streamer(bo);
    const sold = { arrives: await sales.sale({ code }), fails: await sales.sale({ code }) };
    sales.later(15);
    expect(await money(creatorId)).toEqual([0n, 1524n, 0n, []]);
    const refunds = {
      arrives: await sales.refund(sold.arrives, { status: 'pending' }),
      fails: await sales.refund(sold.fails, { status: 'pending' }),
    };
    for (const order of Object.values(sold)) {
      expect(await sales.settle(order)).toMatchObject({ moved: null, held: true });
      expect(await sales.settle(order)).toMatchObject({ moved: null, held: null });
      expect(await holds(order)).toEqual([`place ${WAY}`]);
      // There is nothing for a founder to decide.
      expect(await items(order)).toEqual([]);
    }
    // Whoever is paid now is paid without them, their inviter as well.
    expect(await money(creatorId)).toEqual([0n, 0n, 1524n, ['refund_pending']]);

    await sales.sentBack(refunds.arrives, 'succeeded');
    expect(await sales.settle(sold.arrives)).toMatchObject({ moved: 'taken_back', held: false });
    await sales.sentBack(refunds.fails);
    expect(await sales.settle(sold.fails)).toMatchObject({ moved: null, held: false });
    for (const order of Object.values(sold)) {
      expect(await holds(order)).toEqual([`place ${WAY}`, `release ${WAY}`]);
    }
    expect(await money(creatorId)).toEqual([0n, 762n, 0n, []]);
  });

  it('goes on holding it when the rest is on its way: only the reason is another one', async () => {
    const { code, creatorId } = await sales.streamer();
    const order = await sales.sale({ code });
    await sales.refund(order, { cents: 500n });
    await sales.settle(order);
    sales.later(15);
    const rest = await sales.refund(order, { cents: 2199n, status: 'pending' });
    expect(await sales.settle(order)).toMatchObject({ moved: null, held: true });
    expect(await money(creatorId)).toEqual([0n, 0n, 762n, ['refund_pending']]);
    await sales.sentBack(rest, 'succeeded');
    expect(await sales.settle(order)).toMatchObject({ moved: 'taken_back', held: false });
    expect(await money(creatorId)).toEqual([0n, 0n, 0n, []]);
  });

  it('lets go once the rest goes back too: there is nothing to hold any more', async () => {
    const { code, creatorId } = await sales.streamer();
    const order = await sales.sale({ code });
    const { stripeId } = await sales.refund(order, { cents: 1000n });
    await sales.settle(order);
    expect(await since(stripeId)).toBeNull();
    sales.later(1);
    await sales.refund(order, { cents: 1699n });
    expect(await sales.settle(order)).toMatchObject({ moved: 'taken_back', held: false });
    expect(await holds(order)).toEqual([PLACED, RELEASED]);
    expect(await since(stripeId)).toContain('Nothing of this order is held any more');
    sales.later(20);
    expect(await money(creatorId)).toEqual([0n, 0n, 0n, []]);
    // The founders were told of a part once, and the refund that made it all is none.
    expect(await items(order)).toHaveLength(1);
  });

  it('lets go when the part comes back, and holds it again for the next one', async () => {
    const { code, creatorId } = await sales.streamer();
    const order = await sales.sale({ code });
    const part = await sales.refund(order, { cents: 1000n });
    await sales.settle(order);
    await sales.sentBack(part);
    expect(await sales.settle(order)).toMatchObject({ moved: null, held: false });
    sales.later(15);
    expect(await money(creatorId)).toEqual([0n, 762n, 0n, []]);
    await sales.refund(order, { cents: 500n });
    expect(await sales.settle(order)).toMatchObject({ held: true });
    expect(await money(creatorId)).toEqual([0n, 0n, 762n, ['partial_refund']]);
    expect(await holds(order)).toEqual([PLACED, RELEASED, PLACED]);
    expect(await items(order)).toHaveLength(2);
  });

  it('puts the sale back and holds it when the bank could not accept one of two parts', async () => {
    const { code, creatorId } = await sales.streamer();
    const order = await sales.sale({ code });
    const first = await sales.refund(order, { cents: 1000n });
    sales.later(1);
    await sales.refund(order, { cents: 1699n });
    expect(await sales.settle(order)).toMatchObject({ moved: 'taken_back', held: null });
    await sales.sentBack(first);
    expect(await sales.settle(order)).toMatchObject({ moved: 'put_back', held: true });
    sales.later(15);
    expect(await money(creatorId)).toEqual([0n, 0n, 762n, ['partial_refund']]);
  });

  it('leaves alone what is held for another reason', async () => {
    const { code } = await sales.streamer();
    const order = await sales.sale({ code });
    await sales.app.begin((tx) =>
      placeHold(
        tx,
        { orderId: order.orderId },
        { reason: 'fraud_review', actor: 'system:test', now: sales.now },
      ),
    );
    await sales.refundAll(order);
    expect(await holds(order)).toEqual(['place fraud_review system:test']);
  });
});
