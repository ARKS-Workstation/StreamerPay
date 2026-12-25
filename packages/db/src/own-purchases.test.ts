import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import {
  seedPayoutProfile,
  type OrderToSeed,
  type SeededOrder,
  type SeededStreamer,
} from './fixtures';
import { findOwnPurchases, foundOwnPurchase } from './own-purchases';
import { atOnce, leftAndCameBack, payOut } from './test-helpers';
import { useSales } from './test-sales';

/** A sale that turns out later to be the streamer's own purchase (plan 13; Creator Terms 8.3). */
describe('own purchases that are found later', () => {
  const sales = useSales();
  let bo: SeededStreamer;
  let maya: SeededStreamer;

  beforeEach(async () => {
    sales.later(20);
    bo = await sales.streamer();
    maya = await sales.streamer(bo);
  });

  const find = async () => {
    const { found, failed } = await findOwnPurchases(sales.app, sales.now);
    expect(failed).toEqual([]);
    return found;
  };
  const of = async ({ orderId }: SeededOrder) => {
    const [order] = await sales.sql<{ attribution: string; reasons: string[] | null }[]>`
      SELECT attribution, attribution_reasons AS reasons FROM orders WHERE id = ${orderId}
    `;
    return [order?.attribution, ...(order?.reasons ?? [])];
  };
  /** Maya buys a game for herself. */
  const buys = (wanted: OrderToSeed) => sales.sale({ buyer: { userId: maya.userId }, ...wanted });
  /** What Stripe wrote to us about a payment: whose name was on it. */
  const paidBy = async (
    order: SeededOrder,
    name: string | null,
    type = 'checkout.session.completed',
  ) => {
    const payload = {
      type,
      data: {
        object: {
          id: order.checkoutId,
          payment_intent: order.paymentIntentId,
          customer_details: { name, email: 'someone@example.test' },
        },
      },
    };
    await sales.sql`
      INSERT INTO stripe_events (event_id, type, payload)
      VALUES (${`evt_${randomUUID()}`}, ${type}, ${sales.sql.json(payload)})
    `;
  };
  const paidTo = (name: string, { creatorId } = maya) =>
    seedPayoutProfile(sales.sql, creatorId, { name, createdAt: sales.now });

  describe('by the card, once the streamer pays for an order of their own with it', () => {
    it('takes back what they and their inviter earned, and the boost, to the cent', async () => {
      const cardFingerprint = `fp_${randomUUID()}`;
      const order = await sales.sale({ code: maya.code, cardFingerprint });
      await sales.boost(order);
      expect(await find()).toBe(0);
      const own = await buys({ cardFingerprint, game: 'cozy' });
      expect(await find()).toBe(1);
      expect(await of(order)).toEqual(['self_purchase', 'card']);
      expect(await of(own)).toEqual(['no_code']);
      const publisher = await sales.publisher(order);
      expect((await sales.groups(order)).at(-1)).toMatchObject({
        ...{ key: `reattribution:${order.orderId}`, kind: 'reattribution' },
      });
      // As a sale of nobody's: the platform has its 5%, and the publisher has all the rest.
      expect(await sales.sums(order)).toEqual({
        ...{ [maya.creatorId]: 0, [bo.creatorId]: 0, platform: 127, [publisher]: 2413 },
      });
      const [slots] = await sales.sql`
        SELECT count(*)::int AS used FROM creator_boosts WHERE creator_id = ${maya.creatorId}
      `;
      expect(slots?.used).toBe(1);
      expect(await find()).toBe(0);
    });

    it('for 13 months, and only a card that the streamer has now paid with', async () => {
      const card = () => `fp_${randomUUID()}`;
      const [old, recent, theirs] = [card(), card(), card()];
      const tooOld = await sales.sale({ code: maya.code, cardFingerprint: old });
      sales.later(10);
      const still = await sales.sale({ code: maya.code, cardFingerprint: recent });
      const buyers = await sales.sale({ code: maya.code, cardFingerprint: theirs });
      sales.later(390);
      await buys({ cardFingerprint: old });
      await buys({ cardFingerprint: recent, game: 'cozy' });
      // Somebody else's order, and one of another streamer.
      await sales.sale({ cardFingerprint: theirs });
      await sales.sale({ buyer: { userId: bo.userId }, cardFingerprint: theirs });
      expect(await find()).toBe(1);
      expect(await of(tooOld)).toEqual(['credited']);
      expect(await of(still)).toEqual(['self_purchase', 'card']);
      expect(await of(buyers)).toEqual(['credited']);
    });

    it('also on an account that they have deleted since, if they came back (30.7)', async () => {
      const cardFingerprint = `fp_${randomUUID()}`;
      const order = await sales.sale({ code: maya.code, cardFingerprint });
      await buys({ cardFingerprint, game: 'cozy' });
      await leftAndCameBack(sales.sql, maya);
      expect(await find()).toBe(1);
      expect(await of(order)).toEqual(['self_purchase', 'card']);
    });
  });

  describe('by the name on the payment, once we know the name on their bank account', () => {
    it('in the 90 days in which we may read Stripe’s messages', async () => {
      const tooOld = await sales.sale({ code: maya.code });
      sales.later(1);
      const [one, two, three, four] = [
        await sales.sale({ code: maya.code }),
        await sales.sale({ code: maya.code }),
        await sales.sale({ code: maya.code }),
        await sales.sale({ code: maya.code }),
      ];
      await paidBy(tooOld, 'Maya Lind');
      await paidBy(one, 'LIND MAYA');
      await paidBy(two, 'Maya Lindh');
      await paidBy(three, null);
      // Not what the payment page said.
      await paidBy(four, 'Maya Lind', 'charge.updated');
      sales.later(90);
      expect(await find()).toBe(0);
      await paidTo('Maya Lind');
      expect(await find()).toBe(1);
      expect(await of(one)).toEqual(['self_purchase', 'payout_name']);
      for (const order of [tooOld, two, three, four]) {
        expect(await of(order)).toEqual(['credited']);
      }
    });

    it('also for a sale after that, and by any name that they were ever paid under', async () => {
      await paidTo('Maya Lind');
      await paidTo('Lind Streaming AB');
      sales.later(60);
      const order = await sales.sale({ code: maya.code });
      await paidBy(order, 'Maya Lind');
      const inviters = await sales.sale({ code: maya.code });
      await paidTo('Bo Berg', bo);
      await paidBy(inviters, 'Bo Berg');
      expect(await find()).toBe(1);
      expect(await of(order)).toEqual(['self_purchase', 'payout_name']);
      expect(await of(inviters)).toEqual(['credited']);
    });
  });

  it('both signs are kept', async () => {
    const cardFingerprint = `fp_${randomUUID()}`;
    const order = await sales.sale({ code: maya.code, cardFingerprint });
    await paidBy(order, 'Maya Lind');
    await paidTo('Maya Lind');
    await buys({ cardFingerprint });
    expect(await find()).toBe(1);
    expect(await of(order)).toEqual(['self_purchase', 'card', 'payout_name']);
  });

  it('a sale that was refunded has nothing left to take back, also if the bank sends it back', async () => {
    const cardFingerprint = `fp_${randomUUID()}`;
    const order = await sales.sale({ code: maya.code, cardFingerprint });
    const refund = await sales.refund(order);
    await sales.settle(order);
    await buys({ cardFingerprint });
    expect(await find()).toBe(1);
    expect((await sales.groups(order)).map(({ kind }) => kind)).toEqual(['sale', 'refund']);
    await sales.sentBack(refund);
    await sales.settle(order);
    expect(await sales.sums(order)).toMatchObject({ [maya.creatorId]: 0, [bo.creatorId]: 0 });
  });

  it('an inviter keeps a share that was paid, at our cost; the streamer’s comes off what is next', async () => {
    const cardFingerprint = `fp_${randomUUID()}`;
    const order = await sales.sale({ code: maya.code, cardFingerprint });
    const lines = await sales.sql<{ id: string; account: string; line: string }[]>`
      SELECT id, account_id AS account, line FROM ledger_entries WHERE order_id = ${order.orderId}
    `;
    for (const [who, line] of [
      [maya, 'commission'],
      [bo, 'referral'],
    ] as const) {
      await payOut(sales.sql, who.creatorId, [lines.find((one) => one.line === line)?.id ?? '']);
    }
    await buys({ cardFingerprint });
    expect(await find()).toBe(1);
    const publisher = await sales.publisher(order);
    expect(await sales.sums(order)).toEqual({
      ...{ [maya.creatorId]: 0, [bo.creatorId]: 127, company_cost: -127 },
      ...{ platform: 127, [publisher]: 2413 },
    });
  });

  it('two at once find it once, and a refund at the same moment ends the same', async () => {
    const cardFingerprint = `fp_${randomUUID()}`;
    const order = await sales.sale({ code: maya.code, cardFingerprint });
    await sales.refund(order);
    const found = () =>
      sales.app.begin((tx) => foundOwnPurchase(tx, order.orderId, ['card'], sales.now));
    const results = await atOnce<unknown>(
      sales.sql,
      (tx) => tx`SELECT FROM orders WHERE id = ${order.orderId} FOR UPDATE`,
      [found, found, () => sales.settle(order)],
    );
    expect(results.filter((one) => one === true)).toHaveLength(1);
    expect(await of(order)).toEqual(['self_purchase', 'card']);
    expect(new Set(await sales.standing(order))).toEqual(new Set([0]));
  });

  it('one that goes wrong is named, and the others are done', async () => {
    const [one, other] = [`fp_${randomUUID()}`, `fp_${randomUUID()}`];
    const bad = await sales.sale({ code: maya.code, cardFingerprint: one });
    const good = await sales.sale({ code: maya.code, cardFingerprint: other });
    await buys({ cardFingerprint: one });
    await buys({ cardFingerprint: other, game: 'cozy' });
    await sales.sql.unsafe(`
      CREATE FUNCTION fails() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'no'; END $$;
      CREATE TRIGGER fails BEFORE UPDATE OF attribution ON orders FOR EACH ROW
        WHEN (NEW.id = '${bad.orderId}') EXECUTE FUNCTION fails();
    `);
    const { found, failed } = await findOwnPurchases(sales.app, sales.now);
    expect([found, failed.map(({ orderId }) => orderId)]).toEqual([1, [bad.orderId]]);
    expect(await of(good)).toEqual(['self_purchase', 'card']);
    await sales.sql.unsafe('DROP TRIGGER fails ON orders; DROP FUNCTION fails();');
    expect(await find()).toBe(1);
  });
});
