import type { ChargeFacts, StripeFeeFacts } from '@sp/domain';
import fc from 'fast-check';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { seedOrder, seedStreamer, type OrderToSeed, type SeededOrder } from './fixtures';
import { settleOrder } from './settlement';
import {
  atOnce,
  recordReferralVoid,
  settledCharge,
  someoneWaits,
  useMigratedDatabase,
} from './test-helpers';

const PAID = new Date('2027-03-04T20:00:00Z');
const NOW = new Date('2027-03-04T20:00:07Z');
const DAY = 86_400_000;

describe('what a paid order leaves, and who gets it (plan 5.2)', () => {
  const db = useMigratedDatabase();
  /** The application's own connections: settling is a transaction of its own. */
  let app: postgres.Sql;
  beforeAll(() => {
    app = postgres(db.url, { max: 5, connection: { options: '-c role=sp_app' } });
  });
  afterAll(() => app.end({ timeout: 5 }));

  let made = 0;
  const streamer = (...more: [Parameters<typeof seedStreamer>[2]?]) =>
    seedStreamer(db.sql, `earns_${(made += 1)}`, ...more);
  /** Paid, and nobody has settled it. */
  const paid = (wanted: OrderToSeed = {}) =>
    seedOrder(db.sql, { attribution: null, at: PAID, ...wanted });
  const settle = async (order: SeededOrder, charge: ChargeFacts | null) => {
    const settled = await settleOrder({ sql: app, clock: () => NOW }, order.orderId, charge);
    return { attributed: settled.attributed, sale: settled.sale };
  };
  const withFee = (order: SeededOrder, fee: bigint | StripeFeeFacts[]) =>
    settle(order, settledCharge(order, fee));
  /** The order's lines: which one, whose, and how many cents. */
  const lines = async (orderId: string) => {
    const rows = await db.sql<{ line: string; account: string; cents: string }[]>`
      SELECT line, coalesce(account_id::text, account_type) AS account, amount_cents AS cents
      FROM ledger_entries WHERE order_id = ${orderId} ORDER BY created_at, position
    `;
    return rows.map(({ line, account, cents }) => [line, account, Number(cents)]);
  };
  const publisher = async (slug = 'horror') => {
    const [game] = await db.sql<{ id: string }[]>`
      SELECT publisher_id AS id FROM games WHERE slug = ${slug}
    `;
    return game?.id ?? '';
  };
  const figures = async (orderId: string) => {
    const [row] = await db.sql`
      SELECT total_cents AS a, tax_cents AS t, fee_cents AS f, n_cents AS n,
        stripe_balance_transaction_id AS transaction, fee_exchange_rate AS rate
      FROM orders WHERE id = ${orderId}
    `;
    return row;
  };
  const queueItems = (orderId: string) => db.sql`
    SELECT kind, evidence FROM founder_queue_items
    WHERE subject = ${`invariant:nothing_to_share:${orderId}`}
  `;
  const firstSales = (creatorId: string) => db.sql`
    SELECT occurred_at AS at, source FROM funnel_events
    WHERE subject_id = ${creatorId} AND event = 'creator.first_sale'
  `;

  it('posts the sale in one group, open until the order’s refund window is over', async () => {
    const maya = await streamer();
    const order = await paid({ code: maya.code });
    expect(await withFee(order, 159n)).toEqual({ attributed: 'credited', sale: 'posted' });
    expect(await figures(order.orderId)).toEqual({
      ...{ a: '2699', t: '0', f: '159', n: '2540', rate: null },
      transaction: `txn_of_${order.orderId}`,
    });
    expect(await lines(order.orderId)).toEqual([
      ['commission', maya.creatorId, 762],
      ['platform_share', 'platform', 127],
      ['publisher_share', await publisher(), 1651],
    ]);
    const groups = await db.sql`
      SELECT g.idempotency_key AS key, g.kind, array_agg(DISTINCT e.available_at) AS open_until
      FROM ledger_entry_groups g JOIN ledger_entries e ON e.entry_group_id = g.id
      WHERE g.order_id = ${order.orderId} GROUP BY g.id
    `;
    expect(groups).toEqual([
      {
        ...{ key: `alloc:${order.orderId}`, kind: 'sale' },
        open_until: [new Date(PAID.getTime() + 14 * DAY)],
      },
    ]);
  });

  it('gives the 5% to whoever invited the streamer, worked out from the streamer’s own share', async () => {
    const [alva, bo] = [await streamer(), await streamer()];
    const cleo = await streamer({ invitedBy: bo });
    // Alva invited nobody in this chain, and earns nothing on it.
    expect(alva.creatorId).not.toBe(bo.creatorId);
    const order = await paid({ code: cleo.code });
    await withFee(order, 159n);
    expect(await lines(order.orderId)).toEqual([
      ['commission', cleo.creatorId, 762],
      ['referral', bo.creatorId, 127],
      ['platform_share', 'platform', 0],
      ['publisher_share', await publisher(), 1651],
    ]);
    const [referral] = await db.sql`
      SELECT s.line AS source FROM ledger_entries e JOIN ledger_entries s ON s.id = e.source_entry_id
      WHERE e.order_id = ${order.orderId} AND e.line = 'referral'
    `;
    expect(referral).toEqual({ source: 'commission' });
  });

  // The amounts of Creator Terms 9.7.
  it.each([
    { name: 'no tax', taxCents: 0n, fee: 159n, n: 2540, shares: [762, 127, 1651] },
    { name: '8% on top', taxCents: 216n, fee: 170n, n: 2529, shares: [759, 126, 1644] },
    { name: '20% inside', taxCents: 450n, fee: 159n, n: 2090, shares: [627, 105, 1358] },
  ])('leaves the sales tax out: $name', async ({ name, taxCents, fee, n, shares }) => {
    const { code } = await streamer();
    const order = await paid({ code, taxCents, taxInPrice: name.endsWith('inside') });
    await withFee(order, fee);
    expect(Number((await figures(order.orderId))?.n)).toBe(n);
    expect((await lines(order.orderId)).map(([, , cents]) => cents)).toEqual(shares);
  });

  it('adds up to the cent whatever was charged, taxed and taken', async () => {
    const { code, creatorId } = await streamer();
    const { code: invited, creatorId: recruit } = await streamer({ invitedBy: { creatorId } });
    const half = (n: bigint, bps: bigint) => Number((n * bps + 5_000n) / 10_000n);
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('horror', 'cozy', 'szr'),
        fc.constantFrom(null, code, invited),
        fc.bigInt(0n, 800n),
        fc.boolean(),
        fc.bigInt(0n, 3_100n),
        async (game, of, taxCents, taxInPrice, fee) => {
          const order = await paid({ game, taxCents, taxInPrice, ...(of ? { code: of } : {}) });
          const n = order.snapshot.priceCents - (taxInPrice ? taxCents : 0n) - fee;
          const { sale } = await withFee(order, fee);
          expect(sale).toBe(n > 0n ? 'posted' : 'nothing_to_share');
          expect(Number((await figures(order.orderId))?.n)).toBe(Number(n));
          const [five, thirty] = [half(n, 500n), half(n, 3_000n)];
          const streamers =
            of === code
              ? [
                  ['commission', creatorId, thirty],
                  ['platform_share', 'platform', five],
                ]
              : of
                ? [
                    ['commission', recruit, thirty],
                    ['referral', creatorId, five],
                    ['platform_share', 'platform', 0],
                  ]
                : [['platform_share', 'platform', five]];
          const rest = Number(n) - five - (of ? thirty : 0);
          const shares = [...streamers, ['publisher_share', await publisher(game), rest]];
          expect(await lines(order.orderId)).toEqual(n > 0n ? shares : []);
        },
      ),
      { numRuns: 100 },
    );
  }, 60_000);

  it('goes by what the order was placed under, whatever was changed since', async () => {
    const { code } = await streamer();
    const rates = {
      ...{ creator_bps: 2_500n, platform_bps: 1_000n, referral_bps: 1_000n },
      boost_creator_bps: 5_000n,
    };
    const order = await paid({ code, terms: { rates, refundWindowDays: 30 } });
    await withFee(order, 159n);
    expect((await lines(order.orderId)).map(([, , cents]) => cents)).toEqual([635, 254, 1651]);
    const [until] = await db.sql`
      SELECT DISTINCT available_at AS at FROM ledger_entries WHERE order_id = ${order.orderId}
    `;
    expect(until).toEqual({ at: new Date(PAID.getTime() + 30 * DAY) });
  });

  it('leaves to the company what else Stripe took: tax on the fee, and changing the money', async () => {
    const { code } = await streamer();
    const order = await paid({ code });
    await withFee(order, [
      { type: 'stripe_fee', description: 'Stripe processing fees', amount: 159n },
      { type: 'stripe_fee', description: 'Stripe currency conversion fee', amount: 54n },
      { type: 'tax', description: 'VAT', amount: 40n },
    ]);
    expect(await figures(order.orderId)).toMatchObject({ f: '159', n: '2540' });
  });

  it('turns a fee in another currency back into cents, at Stripe’s own rate', async () => {
    const { code } = await streamer();
    const order = await paid({ code });
    const charge = settledCharge(order, 1_659n);
    if (charge.transaction) {
      charge.transaction = { ...charge.transaction, currency: 'sek', exchangeRate: '10.4312' };
    }
    await settle(order, charge);
    // 1659 öre / 10.4312 = 159.04 cents.
    expect(await figures(order.orderId)).toMatchObject({
      ...{ f: '159', n: '2540', rate: '10.4312000000' },
    });
  });

  describe('while Stripe has not said the card fee', () => {
    it('decides whose sale it is, and posts it once the fee is there', async () => {
      const { code } = await streamer();
      const order = await paid({ code });
      const waiting = { ...settledCharge(order, 0n), transaction: null };
      expect(await settle(order, waiting)).toEqual({
        ...{ attributed: 'credited', sale: 'waits_for_fee' },
      });
      // Settled, and still without a word of the fee.
      expect(await withFee(order, [])).toEqual({ attributed: null, sale: 'waits_for_fee' });
      expect(await settle(order, null)).toEqual({ attributed: null, sale: 'waits_for_fee' });
      expect(await figures(order.orderId)).toMatchObject({ f: null, n: null, transaction: null });
      expect(await lines(order.orderId)).toEqual([]);

      expect(await withFee(order, 159n)).toEqual({ attributed: null, sale: 'posted' });
      expect(await withFee(order, 159n)).toEqual({ attributed: null, sale: null });
      expect(await lines(order.orderId)).toHaveLength(3);
    });

    it('takes no other payment’s fee for it', async () => {
      const order = await paid();
      const other = await paid();
      expect(await settle(order, settledCharge(other, 159n))).toEqual({
        ...{ attributed: 'no_code', sale: 'waits_for_fee' },
      });
      expect(await figures(order.orderId)).toMatchObject({ n: null });
    });

    it('never takes a fee of nothing for a fee', async () => {
      const order = await paid();
      const onlyTax = [{ type: 'tax', description: 'VAT', amount: 40n }];
      expect(await withFee(order, onlyTax)).toMatchObject({ sale: 'waits_for_fee' });
    });
  });

  it('is posted once, however many settle it at once', async () => {
    const { code, creatorId } = await streamer();
    const order = await paid({ code });
    const settled = await atOnce(
      db.sql,
      (tx) => tx`SELECT FROM orders WHERE id = ${order.orderId} FOR UPDATE`,
      [1, 2, 3, 4].map(() => () => withFee(order, 159n)),
    );
    expect(settled.map(({ sale }) => sale).filter(Boolean)).toEqual(['posted']);
    expect(await lines(order.orderId)).toHaveLength(3);
    expect(await firstSales(creatorId)).toHaveLength(1);
  });

  it('is all or nothing: what the ledger refuses leaves the order as it was', async () => {
    const { code } = await streamer();
    const order = await paid({ code });
    await db.sql`ALTER TABLE ledger_entries ADD CONSTRAINT in_the_way CHECK (false) NOT VALID`;
    await expect(withFee(order, 159n)).rejects.toThrow('in_the_way');
    await db.sql`ALTER TABLE ledger_entries DROP CONSTRAINT in_the_way`;
    expect(await figures(order.orderId)).toMatchObject({ f: null, n: null });
    expect(await withFee(order, 159n)).toEqual({ attributed: 'credited', sale: 'posted' });
  });

  describe('an order that leaves nothing to share (5.2 step 5)', () => {
    it.each([
      { name: 'nothing', fee: 2699n, n: '0' },
      { name: 'less than nothing', fee: 2750n, n: '-51' },
    ])('posts no line and tells the founders once: $name', async ({ fee, n }) => {
      const { code, creatorId } = await streamer();
      const order = await paid({ code });
      expect(await withFee(order, fee)).toEqual({
        ...{ attributed: 'credited', sale: 'nothing_to_share' },
      });
      expect(await withFee(order, fee)).toEqual({ attributed: null, sale: null });
      expect(await figures(order.orderId)).toMatchObject({ n });
      expect(await lines(order.orderId)).toEqual([]);
      expect(await firstSales(creatorId)).toEqual([]);
      expect(await queueItems(order.orderId)).toEqual([
        {
          kind: 'invariant',
          evidence: {
            summary:
              'The tax and the card fee took all of a payment, so nobody earns on this sale.',
            facts: [
              { label: 'Order', value: { code: order.orderId } },
              { label: 'Charged', value: { cents: 2699 } },
              { label: 'Sales tax', value: { cents: 0 } },
              { label: 'Card fee', value: { cents: Number(fee) } },
            ],
          },
        },
      ]);
      // Nothing more will come of it, so its buyer can delete their account.
      expect(await db.sql`SELECT order_is_open(${order.orderId}) AS open`).toEqual([
        { open: false },
      ]);
    });

    it('is still open to whatever may come while its fee is not known, as is one with a sale to post', async () => {
      const [waits, sells] = [await paid(), await seedOrder(db.sql)];
      for (const { orderId } of [waits, sells]) {
        expect(await db.sql`SELECT order_is_open(${orderId}) AS open`).toEqual([{ open: true }]);
      }
      await withFee(waits, 159n);
      expect(await db.sql`SELECT order_is_open(${waits.orderId}) AS open`).toEqual([
        { open: false },
      ]);
    });
  });

  describe('a referral that ended', () => {
    it('leaves the 5% to the platform when it was voided after the checkout', async () => {
      const bo = await streamer();
      const cleo = await streamer({ invitedBy: bo });
      const order = await paid({ code: cleo.code });
      expect(order.snapshot.referrerCreatorId).toBe(bo.creatorId);
      await recordReferralVoid(db.sql, cleo.creatorId);
      await withFee(order, 159n);
      expect(await lines(order.orderId)).toEqual([
        ['commission', cleo.creatorId, 762],
        ['platform_share', 'platform', 127],
        ['publisher_share', await publisher(), 1651],
      ]);
    });

    it('is seen also when the void comes at that very moment', async () => {
      const cleo = await streamer({ invitedBy: await streamer() });
      const order = await paid({ code: cleo.code });
      let settled: ReturnType<typeof withFee> | undefined;
      await db.sql.begin(async (tx) => {
        const [founder] = await tx<{ id: string }[]>`
          INSERT INTO users (email, email_normalized) VALUES ('at.once@group.test', 'at.once@group.test')
          RETURNING id
        `;
        await tx`INSERT INTO founders (user_id) VALUES (${founder?.id ?? ''})`;
        await tx`SELECT record_referral_void(${cleo.creatorId}, 'same bank account', ${founder?.id ?? ''})`;
        settled = withFee(order, 159n);
        await someoneWaits(db.sql);
      });
      expect(await settled).toMatchObject({ sale: 'posted' });
      expect((await lines(order.orderId)).map(([line]) => line)).toEqual([
        ...['commission', 'platform_share', 'publisher_share'],
      ]);
    });

    it('goes by the time of the checkout: an inviter who had not agreed by then gets nothing', async () => {
      const bo = await streamer();
      const cleo = await streamer({ invitedBy: bo });
      await db.sql`
        UPDATE terms_acceptances SET accepted_at = ${new Date(PAID.getTime() + 1_000)}
        WHERE user_id = ${bo.userId}
      `;
      const [before, after] = [
        await paid({ code: cleo.code }),
        await paid({ code: cleo.code, at: new Date(PAID.getTime() + 2_000) }),
      ];
      for (const order of [before, after]) await withFee(order, 159n);
      const has = async (order: SeededOrder) =>
        (await lines(order.orderId)).some(([line]) => line === 'referral');
      expect([await has(before), await has(after)]).toEqual([false, true]);
    });
  });

  describe('a streamer’s first sale (11.7 S5)', () => {
    it('is put down once, with when it was paid', async () => {
      const { code, creatorId } = await streamer();
      for (const minutes of [0, 5]) {
        const at = new Date(PAID.getTime() + minutes * 60_000);
        await withFee(await paid({ code, at }), 159n);
      }
      expect(await firstSales(creatorId)).toEqual([{ at: PAID, source: 'settlement' }]);
    });

    it('is no purchase of their own, no sale of somebody else’s, and nothing once they have gone', async () => {
      const maya = await streamer();
      await withFee(await paid({ code: maya.code, buyer: { userId: maya.userId } }), 159n);
      await withFee(await paid(), 159n);
      expect(await firstSales(maya.creatorId)).toEqual([]);
      const order = await paid({ code: maya.code });
      await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${maya.creatorId}`;
      expect(await withFee(order, 159n)).toMatchObject({ sale: 'posted' });
      expect(await firstSales(maya.creatorId)).toEqual([]);
    });
  });
});
