import { randomUUID } from 'node:crypto';

import type postgres from 'postgres';
import { beforeAll, describe, expect, it } from 'vitest';

import { payableLines } from './balances';
import { closeAccount } from './closing';
import { payOut, type SeededOrder, type SeededStreamer } from './fixtures';
import type { TransactionalQueue } from './messages';
import { findFaults, MONEY_CHECKS, moneyCheck, type Fault, type MoneyCheck } from './money-checks';
import { foundOwnPurchase } from './own-purchases';
import { moveVoidedShare } from './reversals';
import { creditSales, takeSalesBack } from './sale-corrections';
import { recordSecondPayment } from './second-payments';
import { settleOrder } from './settlement';
import { recordReferralVoid, seedCreator, settledCharge } from './test-helpers';
import { EXAMPLES, useSales, type Sales } from './test-sales';

type Found = Partial<Record<MoneyCheck, Fault[]>>;

/** What every check finds wrong at this moment, over everything there is. */
async function everything(sql: postgres.Sql | postgres.TransactionSql, now: Date): Promise<Found> {
  const [all] = await sql<Record<'order' | 'streamer' | 'payout', string[]>[]>`
    SELECT ARRAY (SELECT id::text FROM orders) AS order, ARRAY (SELECT id::text FROM creators) AS streamer,
      ARRAY (SELECT id::text FROM payouts) AS payout
  `;
  const found: Found = {};
  for (const name of MONEY_CHECKS) {
    const faults = await findFaults(sql, name, { ids: all?.[moneyCheck(name).of] ?? [], now });
    if (faults.length > 0) found[name] = faults;
  }
  return found;
}

/** Undoes a transaction that has said what it had to. */
class Undone extends Error {}

/**
 * What the checks find once `change` is done to the rows, with every rule that the database has for them
 * switched off, as after a restore that went wrong. Nothing of it stays.
 */
async function afterBreaking(
  { sql, now }: Sales,
  change: (tx: postgres.TransactionSql) => Promise<unknown>,
): Promise<Found> {
  let found: Found = {};
  try {
    await sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await change(tx);
      found = await everything(tx, now);
      throw new Undone();
    });
  } catch (error) {
    if (!(error instanceof Undone)) throw error;
  }
  return found;
}

/** Which checks failed, and about what. */
const about = (found: Found) =>
  Object.fromEntries(
    Object.entries(found).map(([check, faults]) => [check, faults.map(({ id }) => id)]),
  );
/** The amounts and names that a fault is shown with, by their labels. */
const facts = (fault: Fault | undefined) =>
  Object.fromEntries(
    (fault?.facts ?? []).map(({ label, value }) => [label, Object.values(value)[0]]),
  );

/** The ID that Stripe's own movement of a payment gets here. */
const movement = (
  tx: postgres.TransactionSql,
  source: string | null,
  row: {
    subject: 'payment' | 'refund' | 'dispute';
    cents: number | null;
    card?: number;
    currency?: string;
    rate?: string;
  },
) => tx`
  INSERT INTO stripe_balance_transactions (id, type, reporting_category, subject, source_id, currency,
    exchange_rate, amount, fee, net, cents, card_fee_cents, created_at)
  VALUES (${`txn_${randomUUID()}`}, 'charge', 'charge', ${row.subject}, ${source},
    ${row.currency ?? 'usd'}, ${row.rate ?? null}, ${row.cents ?? 0}, 0, ${row.cents ?? 0}, ${row.cents},
    ${row.card ?? null}, now())
`;

describe('the checks of the money (plan 5.7)', () => {
  const sales = useSales();
  const shop = {} as Record<
    | 'normal'
    | 'referred'
    | 'boosted'
    | 'own'
    | 'noCode'
    | 'refunded'
    | 'sentBack'
    | 'disputed'
    | 'won'
    | 'lost'
    | 'nothing'
    | 'part'
    | 'foundOwn'
    | 'voided'
    | 'paidVoid'
    | 'absorbed'
    | 'twice'
    | 'waiting'
    | 'fraud'
    | 'credited'
    | 'kept',
    SeededOrder
  >;
  let maya: SeededStreamer;
  let bo: SeededStreamer;
  let secondPayment = '';
  let payoutId = '';

  const lineOf = async (order: SeededOrder, line: string) => {
    const [row] = await sales.sql<{ id: string }[]>`
      SELECT id FROM ledger_entries WHERE order_id = ${order.orderId} AND line = ${line}
        AND reverses_entry_id IS NULL ORDER BY id LIMIT 1
    `;
    return row?.id ?? '';
  };

  /** A shop in which everything happened that can happen, by the code that does it in production. */
  beforeAll(async () => {
    [bo, maya] = [await sales.streamer(), await sales.streamer()];
    const invited = await sales.streamer(bo);
    shop.normal = await sales.sale({ code: maya.code });
    shop.referred = await sales.sale({ code: invited.code, taxCents: 250n });
    shop.noCode = await sales.sale({ taxCents: 600n, taxInPrice: true });
    shop.own = await sales.sale({ code: maya.code, buyer: { userId: maya.userId } });
    const five = await sales.streamer();
    for (let i = 0; i < 5; i += 1) {
      const order = await sales.sale({ code: five.code });
      await sales.boost(order);
      if (i === 0) shop.boosted = order;
    }
    // Every kind of sale goes back, and half of them come to us again.
    for (const example of EXAMPLES) {
      const { order } = await sales.example(example);
      await sales.refundAll(order);
      if (example.with.boosted && !example.with.referred) shop.refunded = order;
      const again = await sales.example(example);
      const refund = await sales.refund(again.order);
      await sales.settle(again.order);
      await sales.sentBack(refund);
      await sales.settle(again.order);
      if (example.with.boosted && example.with.referred) shop.sentBack = again.order;
    }
    for (const [name, end] of [
      ['disputed', null],
      ['won', { status: 'won', taken: false, returned: 1500n }],
      ['lost', { status: 'lost' }],
    ] as const) {
      const order = await sales.sale({ code: invited.code });
      const id = await sales.dispute(order);
      await sales.settle(order);
      if (end) await sales.dispute(order, { id, ...end });
      await sales.settle(order);
      shop[name] = order;
    }
    // The tax and the card took all of it, and then it went back.
    shop.nothing = await sales.sale({ code: maya.code, fee: 2700n });
    await sales.refundAll(shop.nothing);
    await sales.sale({ fee: 2999n });
    shop.part = await sales.sale({ code: maya.code });
    await sales.refund(shop.part, { cents: 1000n });
    await sales.dispute(await sales.sale({ code: maya.code }), { cents: 500n });
    await sales.settle(shop.part);
    // One that nobody has settled yet, though its money is back already.
    shop.waiting = await sales.paid({ code: maya.code });
    await sales.refund(shop.waiting);

    // Found out later: the streamer's own purchase, of each kind of sale.
    for (const example of EXAMPLES.filter((one) => one.with.code && !one.with.own)) {
      const { order } = await sales.example(example);
      await sales.app.begin((tx) => foundOwnPurchase(tx, order.orderId, ['card'], sales.now));
      shop.foundOwn = order;
    }

    // Invitations that a founder voided: before the share was paid out, and after.
    const [guest, paidGuest] = [await sales.streamer(bo), await sales.streamer(bo)];
    shop.voided = await sales.sale({ code: guest.code });
    shop.paidVoid = await sales.sale({ code: paidGuest.code });
    await payOut(sales.sql, bo.creatorId, [await lineOf(shop.paidVoid, 'referral')]);
    for (const { creatorId } of [guest, paidGuest]) await recordReferralVoid(sales.sql, creatorId);
    for (const { orderId } of [shop.voided, shop.paidVoid]) {
      await sales.app.begin((tx) => moveVoidedShare(tx, orderId, sales.now));
    }
    await sales.sale({ code: guest.code });
    // The inviter keeps what they were paid for a sale that is refunded, and the company bears it.
    shop.absorbed = await sales.sale({ code: invited.code });
    payoutId = await payOut(sales.sql, bo.creatorId, [await lineOf(shop.absorbed, 'referral')]);
    await sales.refundAll(shop.absorbed);
    // A payout that the bank sent back, and one that is still a draft.
    const returned = await sales.sale({ code: maya.code });
    await payOut(sales.sql, maya.creatorId, [await lineOf(returned, 'commission')], {
      to: 'failed',
    });
    await payOut(sales.sql, five.creatorId, [await lineOf(shop.boosted, 'commission')], {
      to: 'draft',
    });

    // What a founder said about whose sale an order is: fraud, and credited after all, each kind of it.
    const { userId: founderId } = await seedCreator(sales.sql, 'ada');
    await sales.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
    const queue: TransactionalQueue = { send: async () => 'job' };
    const correct = async (order: SeededOrder, creatorId: string, credited: boolean) => {
      const change = {
        ...{ creatorId, founderId, reason: 'They wrote to us', requestId: 'request' },
        ...{ orderIds: [order.orderId], now: sales.now },
        notice: () => ({ kind: 'review', subject: 'A sale', body: 'A sale.' }) as const,
      };
      await (credited
        ? creditSales(sales.app, queue, change)
        : takeSalesBack(sales.app, queue, { ...change, why: 'software' }));
    };
    for (const example of EXAMPLES.filter((one) => one.with.code)) {
      const { order, maya: whose } = await sales.example(example);
      if (!example.with.own) await correct(order, whose, false);
      if (example.with.boosted) shop.fraud = order;
      const again = await sales.example(example);
      if (!example.with.own) await correct(again.order, again.maya, false);
      await correct(again.order, again.maya, true);
      if (example.with.boosted && example.with.referred) shop.credited = again.order;
    }
    // And one whose inviter was paid their share, and kept it.
    const third = await sales.streamer(bo);
    shop.kept = await sales.sale({ code: third.code });
    await payOut(sales.sql, bo.creatorId, [await lineOf(shop.kept, 'referral')]);
    for (const credited of [false, true]) await correct(shop.kept, third.creatorId, credited);

    // Paid twice, and the second payment is back with the buyer. The bank asked for it as well.
    shop.twice = await sales.sale({ code: maya.code });
    secondPayment = `pi_${randomUUID().slice(0, 13)}`;
    const charge = `ch_${randomUUID().slice(0, 13)}`;
    await sales.app.begin((tx) =>
      recordSecondPayment(tx, {
        ...{ orderId: shop.twice.orderId, paymentIntentId: secondPayment, chargeId: charge },
        ...{ totalCents: 2699n, taxCents: 0n, paidAt: sales.now },
      }),
    );
    await sales.dispute(shop.twice, { secondPaymentId: secondPayment });
    await settleOrder(
      { sql: sales.app, clock: () => sales.now },
      shop.twice.orderId,
      settledCharge({ ...shop.twice, chargeId: charge }, 174n),
    );
    // An order that nobody paid for.
    await sales.paid({ status: 'expired', attribution: undefined });
    // A free copy, which the ledger never hears of.
    const free = await sales.paid({ status: 'created', attribution: undefined });
    await sales.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        UPDATE orders SET status = 'paid', paid_at = ${sales.now}, attribution = 'free_copy',
          discount_cents = list_price_cents, price_cents = 0, tax_cents = 0, total_cents = 0,
          fee_cents = 0, n_cents = 0, unsettled_since = NULL
        WHERE id = ${free.orderId}
      `;
    });
    // Accounts that closed: what was earned before is still theirs, and the platform keeps the share of
    // an inviter who had left before the sale.
    const [leaver, stayed] = [await sales.streamer(), await sales.streamer()];
    const invitedByLeaver = await sales.streamer(leaver);
    await sales.sale({ code: invitedByLeaver.code });
    await sales.sale({ code: leaver.code });
    await sales.sale({ code: stayed.code });
    const hours = (count: number) => new Date(sales.now.getTime() + count * 3_600_000);
    for (const { userId } of [leaver, stayed]) {
      await closeAccount(sales.app, { userId, scope: 'account', now: hours(1) });
    }
    await sales.sale({ code: invitedByLeaver.code, at: hours(2) });
    // One of them gets their final payout, without the share, which still waits for a check.
    const last = await payableLines(sales.app, leaver.creatorId, hours(40 * 24), {
      asIfByHand: true,
    });
    expect(last.amountCents).toBe(762n);
    await payOut(
      sales.sql,
      leaver.creatorId,
      last.lines.map(({ id }) => id),
    );
  }, 120_000);

  it('find nothing wrong with everything that is right, as the application’s own role', async () => {
    expect(await everything(sales.app, sales.now)).toEqual({});
    // And there was something to look at.
    const [counted] = await sales.sql<{ orders: number; groups: string[] }[]>`
      SELECT count(DISTINCT o.id)::int AS orders, array_agg(DISTINCT g.kind ORDER BY g.kind) AS groups
      FROM orders o LEFT JOIN ledger_entry_groups g ON g.order_id = o.id
    `;
    expect(counted?.orders).toBeGreaterThan(35);
    expect(counted?.groups.filter((kind) => kind !== null)).toEqual([
      ...['boost', 'correction', 'cost', 'dispute_reinstated', 'dispute_withdrawn'],
      ...['reattribution', 'refund', 'refund_failed', 'sale', 'void'],
    ]);
  });

  it('look at what they are given, and at nothing else', async () => {
    await sales.sql
      .begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`UPDATE orders SET list_price_cents = 1999, discount_cents = 0, price_cents = 1999`;
        const { orderId } = shop.normal;
        const now = sales.now;
        expect(await findFaults(tx, 'price', { ids: [orderId], now })).toHaveLength(1);
        expect(await findFaults(tx, 'price', { ids: [], now })).toEqual([]);
        throw new Undone();
      })
      .catch((error: unknown) => {
        if (!(error instanceof Undone)) throw error;
      });
  });

  it('charged: the total is what Stripe moved, and what its message says', async () => {
    const { orderId, chargeId, paymentIntentId } = shop.normal;
    const right = await afterBreaking(sales, async (tx) => {
      await movement(tx, chargeId, { subject: 'payment', cents: 2699, card: 159 });
      // Another currency can miss a cent on the way, and may say nothing in dollars at all.
      const kronor = { subject: 'payment', currency: 'sek', rate: '10.2' } as const;
      await movement(tx, shop.noCode.chargeId, { ...kronor, cents: 2998, card: 159 });
      await movement(tx, shop.own.chargeId, { ...kronor, cents: null });
    });
    expect(right).toEqual({});

    const moved = await afterBreaking(sales, (tx) =>
      movement(tx, chargeId, { subject: 'payment', cents: 2700, card: 159 }),
    );
    expect(about(moved)).toEqual({ charged: [orderId] });
    expect(facts(moved.charged?.[0])).toEqual({
      ...{ Order: orderId, Payment: paymentIntentId },
      ...{ 'In our books': 2699, 'At Stripe': 2700 },
    });
    const converted = await afterBreaking(sales, (tx) =>
      movement(tx, chargeId, { subject: 'payment', currency: 'sek', rate: '10.2', cents: 2701 }),
    );
    expect(about(converted)).toEqual({ charged: [orderId] });

    const said = await afterBreaking(sales, (tx) =>
      message(tx, paymentIntentId, { amount_total: 2698, total_details: { amount_tax: 0 } }),
    );
    expect(about(said)).toEqual({ charged: [orderId] });
    // A payment that was made twice is looked at as well.
    const second = await afterBreaking(sales, (tx) =>
      message(tx, secondPayment, { amount_total: 2700, total_details: { amount_tax: 0 } }),
    );
    expect(about(second)).toEqual({ charged: [shop.twice.orderId] });
  });

  it('tax: the tax is what Stripe’s message says', async () => {
    const { orderId, paymentIntentId } = shop.referred;
    const say = (tax: number) =>
      afterBreaking(sales, (tx) =>
        message(tx, paymentIntentId, { amount_total: 2949, total_details: { amount_tax: tax } }),
      );
    expect(await say(250)).toEqual({});
    const wrong = await say(251);
    expect(about(wrong)).toEqual({ tax: [orderId] });
    expect(facts(wrong.tax?.[0])).toMatchObject({ 'In our books': 250, 'At Stripe': 251 });
  });

  it('price: a buyer pays what the page said, with the tax on top or in it', async () => {
    const { orderId } = shop.referred;
    const found = await afterBreaking(
      sales,
      (tx) => tx`
        UPDATE orders SET list_price_cents = 2600, discount_cents = 0, price_cents = 2600
        WHERE id = ${orderId}
      `,
    );
    expect(about(found)).toEqual({ price: [orderId] });
    expect(facts(found.price?.[0])).toMatchObject({ Price: 2600, 'Sales tax': 250, Charged: 2949 });
  });

  it('card_fee: the fee is what Stripe took for the card', async () => {
    const { orderId, chargeId } = shop.normal;
    const found = await afterBreaking(sales, (tx) =>
      movement(tx, chargeId, { subject: 'payment', cents: 2699, card: 160 }),
    );
    expect(about(found)).toEqual({ card_fee: [orderId] });
    expect(facts(found.card_fee?.[0])).toMatchObject({ 'In our books': 159, 'At Stripe': 160 });
  });

  it('net: N is what was charged, less the tax, less the fee, and every settled order has one', async () => {
    const { orderId } = shop.noCode;
    // The table has a rule for it, so this takes somebody who removed that.
    const withoutRules = async (tx: postgres.TransactionSql) => {
      const rules = await tx<{ name: string }[]>`
        SELECT conname AS name FROM pg_constraint
        WHERE conrelid = 'orders'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%n_cents%'
      `;
      for (const { name } of rules) await tx`ALTER TABLE orders DROP CONSTRAINT ${tx(name)}`;
    };
    const off = await afterBreaking(sales, async (tx) => {
      await withoutRules(tx);
      await tx`UPDATE orders SET n_cents = n_cents + 1 WHERE id = ${orderId}`;
    });
    expect(about(off).net).toEqual([orderId]);
    expect(facts(off.net?.[0])).toMatchObject({ Charged: 2999, 'Sales tax': 600, 'Card fee': 159 });
    const none = await afterBreaking(sales, async (tx) => {
      await withoutRules(tx);
      await tx`UPDATE orders SET n_cents = NULL, fee_cents = NULL WHERE id = ${orderId}`;
    });
    expect(about(none)).toMatchObject({ net: [orderId], one_sale: [orderId] });
  });

  it('one_sale: a paid order has one sale, and one that left nothing or was not paid has none', async () => {
    const { orderId } = shop.noCode;
    const gone = await afterBreaking(sales, async (tx) => {
      await tx`DELETE FROM ledger_entries WHERE order_id = ${orderId}`;
      await tx`DELETE FROM ledger_entry_groups WHERE order_id = ${orderId}`;
    });
    expect(about(gone)).toEqual({ one_sale: [orderId], standing: [orderId] });
    expect(facts(gone.one_sale?.[0])).toMatchObject({ N: 2240, 'Sales in the ledger': '0' });

    const [unpaid] = await sales.sql<{ id: string }[]>`
      SELECT id FROM orders WHERE status = 'expired' LIMIT 1
    `;
    for (const id of [unpaid?.id ?? '', shop.nothing.orderId]) {
      const extra = await afterBreaking(
        sales,
        (tx) => tx`
          INSERT INTO ledger_entry_groups (idempotency_key, kind, order_id)
          VALUES (${`alloc:${id}`}, 'sale', ${id})
        `,
      );
      expect(about(extra).one_sale).toEqual([id]);
    }
    const second = await afterBreaking(sales, async (tx) => {
      await tx`DROP INDEX ledger_entry_groups_one_sale`;
      await tx`
        INSERT INTO ledger_entry_groups (idempotency_key, kind, order_id)
        VALUES (${`alloc:again:${orderId}`}, 'sale', ${orderId})
      `;
    });
    expect(about(second)).toMatchObject({ one_sale: [orderId] });
  });

  /** Changes one line of an order by some cents, or of another posting than its sale. */
  const change =
    (order: SeededOrder, line: string, by: number, kind = 'sale') =>
    async (tx: postgres.TransactionSql) => {
      const changed = await tx`
      UPDATE ledger_entries e SET amount_cents = e.amount_cents + ${by} FROM ledger_entry_groups g
      WHERE g.id = e.entry_group_id AND g.kind = ${kind} AND e.order_id = ${order.orderId}
        AND e.line = ${line}
    `;
      expect(changed.count).toBe(1);
    };

  it('posting_sum: the lines of a sale come to N, and a boost to nothing', async () => {
    const { orderId } = shop.normal;
    const sale = await afterBreaking(sales, change(shop.normal, 'publisher_share', 1));
    expect(about(sale)).toEqual({ posting_sum: [orderId], standing: [orderId] });
    expect(facts(sale.posting_sum?.[0])).toMatchObject({
      ...{ Posting: `alloc:${orderId}`, 'Should come to': 2540, 'Comes to': 2541 },
    });
    const boost = await afterBreaking(sales, change(shop.boosted, 'publisher_share', -1, 'boost'));
    expect(about(boost)).toEqual({
      ...{ posting_sum: [shop.boosted.orderId], standing: [shop.boosted.orderId] },
    });
    expect(facts(boost.posting_sum?.[0])).toMatchObject({ 'Should come to': 0, 'Comes to': -1 });
  });

  it('shares: every share is its rate of N, rounded half-up', async () => {
    const id = shop.normal.orderId;
    const platform = await afterBreaking(sales, async (tx) => {
      await change(shop.normal, 'platform_share', 1)(tx);
      await change(shop.normal, 'publisher_share', -1)(tx);
    });
    expect(about(platform)).toEqual({ shares: [id] });
    expect(facts(platform.shares?.[0])).toEqual({
      ...{ Order: id, Line: 'platform_share', 'Should be': 127, 'In the ledger': 128 },
    });
    const streamer = await afterBreaking(sales, async (tx) => {
      await change(shop.normal, 'commission', -1)(tx);
      await change(shop.normal, 'publisher_share', 1)(tx);
    });
    expect(about(streamer)).toEqual({ shares: [id], commission: [id] });
    // The platform has nothing of a sale that somebody was invited for.
    const both = await afterBreaking(sales, async (tx) => {
      await change(shop.referred, 'platform_share', 127)(tx);
      await change(shop.referred, 'publisher_share', -127)(tx);
    });
    expect(about(both)).toEqual({ shares: [shop.referred.orderId] });
    const boost = await afterBreaking(sales, async (tx) => {
      await change(shop.boosted, 'boost', -1, 'boost')(tx);
      await change(shop.boosted, 'publisher_share', 1, 'boost')(tx);
    });
    expect(about(boost)).toEqual({
      ...{ shares: [shop.boosted.orderId], commission: [shop.boosted.orderId] },
    });
  });

  // The triggers hold the new lines of a correction to N and not each to its rate.
  it('shares: of a correction too, whoever gets too much of it', async () => {
    /** Changes one of the new lines of an order's last correction. */
    const corrected =
      ({ orderId }: SeededOrder, by: Record<string, number>) =>
      async (tx: postgres.TransactionSql) => {
        for (const [line, cents] of Object.entries(by)) {
          const { count } = await tx`
            UPDATE ledger_entries SET amount_cents = amount_cents + ${cents}
            WHERE reverses_entry_id IS NULL AND line = ${line} AND entry_group_id = (
              SELECT id FROM ledger_entry_groups WHERE order_id = ${orderId} AND kind = 'correction'
              ORDER BY id DESC LIMIT 1
            )
          `;
          expect(count).toBe(1);
        }
      };
    // All of the publisher's money on the platform's account.
    const all = await afterBreaking(
      sales,
      corrected(shop.fraud, { platform_share: 2413, publisher_share: -2413 }),
    );
    expect(about(all)).toEqual({ shares: [shop.fraud.orderId] });
    expect(facts(all.shares?.[0])).toEqual({
      ...{ Order: shop.fraud.orderId, Line: 'platform_share' },
      ...{ 'Should be': 127, 'In the ledger': 2540 },
    });
    // The platform has nothing of one whose inviter has a share of it, now or from before.
    for (const order of [shop.credited, shop.kept]) {
      const cent = await afterBreaking(
        sales,
        corrected(order, { platform_share: 1, publisher_share: -1 }),
      );
      expect(about(cent)).toEqual({ shares: [order.orderId] });
      expect(facts(cent.shares?.[0])).toMatchObject({ 'Should be': 0, 'In the ledger': 1 });
    }
    // What the publisher lacks is with nobody whose share has a rate.
    const lacks = await afterBreaking(sales, corrected(shop.kept, { publisher_share: -5 }));
    expect(facts(lacks.shares?.[0])).toMatchObject({
      ...{ Line: 'publisher_share', 'Should be': 1651, 'In the ledger': 1646 },
    });
  });

  it('shares: the publisher’s is on the account of whose game it is', async () => {
    const [other] = await sales.sql<{ id: string }[]>`
      INSERT INTO publishers (name) VALUES ('Somebody Else AB') RETURNING id
    `;
    for (const { orderId } of [shop.normal, shop.boosted, shop.foundOwn, shop.fraud]) {
      const found = await afterBreaking(
        sales,
        (tx) => tx`
          UPDATE ledger_entries SET account_id = ${other?.id ?? ''}
          WHERE order_id = ${orderId} AND line = 'publisher_share'
        `,
      );
      expect(about(found)).toEqual({ shares: [orderId] });
      expect(facts(found.shares?.[0])).toMatchObject({
        ...{ Line: 'publisher_share', 'On the account of': 'Somebody Else AB' },
      });
    }
  });

  it('standing: a sale is taken back with its money, and stands otherwise', async () => {
    const { orderId } = shop.noCode;
    const back = await afterBreaking(
      sales,
      (tx) => tx`
        INSERT INTO refunds (order_id, stripe_refund_id, amount_cents, path, status)
        VALUES (${orderId}, 're_unposted', 2999, 'external', 'succeeded')
      `,
    );
    expect(about(back)).toEqual({ standing: [orderId], card_cost: [orderId] });
    expect(facts(back.standing?.[0])).toMatchObject({
      ...{ 'The money': 'Is with the buyer again', 'Should stand': 0, Stands: 2240 },
      ...{ 'Lines not at zero': '2' },
    });
    // A bank takes what it makes of the amount by its own rate. Most of the payment is all of it, and less
    // is a part, for which nothing is posted yet (P4).
    const lost = (cents: number) =>
      afterBreaking(
        sales,
        (tx) => tx`
          INSERT INTO disputes (order_id, stripe_dispute_id, status, amount_cents, taken_cents)
          VALUES (${orderId}, 'du_unposted', 'lost', ${cents}, ${cents})
        `,
      );
    expect(about(await lost(2400))).toEqual({ standing: [orderId], card_cost: [orderId] });
    expect(about(await lost(2399))).toEqual({});
    // The bank sent it back, and nothing was put back in the ledger.
    const id = shop.refunded.orderId;
    const failed = await afterBreaking(
      sales,
      (tx) => tx`UPDATE refunds SET status = 'failed' WHERE order_id = ${id}`,
    );
    expect(about(failed)).toEqual({ standing: [id], commission: [id], card_cost: [id] });
    expect(facts(failed.standing?.[0])).toMatchObject({ 'Should stand': 2540, Stands: 0 });
    // It comes to nothing, and yet somebody has what another lacks.
    const mixed = await afterBreaking(sales, async (tx) => {
      await tx`
        UPDATE ledger_entries SET amount_cents = amount_cents + 100
        WHERE id IN (SELECT r.id FROM ledger_entries r JOIN ledger_entries e ON e.id = r.reverses_entry_id
                     WHERE e.order_id = ${id} AND e.line = 'commission')
      `;
      await tx`
        UPDATE ledger_entries SET amount_cents = amount_cents - 100
        WHERE id IN (SELECT r.id FROM ledger_entries r JOIN ledger_entries e ON e.id = r.reverses_entry_id
                     WHERE e.order_id = ${id} AND e.line = 'platform_share')
      `;
    });
    expect(about(mixed)).toEqual({ standing: [id] });
    expect(facts(mixed.standing?.[0])).toMatchObject({ Stands: 0, 'Lines not at zero': '2' });
  });

  it('cause: a reversal names a refund or a dispute of its order', async () => {
    for (const { orderId } of [shop.refunded, shop.won]) {
      const [group] = await sales.sql<{ id: string }[]>`
        SELECT id FROM ledger_entry_groups
        WHERE order_id = ${orderId} AND kind IN ('refund', 'dispute_reinstated')
      `;
      const kind = orderId === shop.won.orderId ? 'dispute:du_other:reinstated' : 'refund:re_other';
      const found = await afterBreaking(
        sales,
        (tx) =>
          tx`UPDATE ledger_entry_groups SET idempotency_key = ${kind} WHERE id = ${group?.id ?? ''}`,
      );
      expect(about(found).cause).toEqual([orderId]);
      expect(facts(found.cause?.[0])).toEqual({ Order: orderId, Posting: kind });
    }
  });

  it('commission: whoever has the code has what they earned on a sale that stands', async () => {
    const id = shop.normal.orderId;
    const elsewhere = await afterBreaking(
      sales,
      (tx) => tx`
        UPDATE ledger_entries SET account_id = ${bo.creatorId}
        WHERE order_id = ${id} AND line = 'commission'
      `,
    );
    expect(about(elsewhere)).toEqual({ commission: [id] });
    expect(facts(elsewhere.commission?.[0])).toEqual({
      ...{ Order: id, 'They earn': 762, 'They have': 0, 'On other accounts': 762 },
    });
    // Its slot is taken and the boost is not there.
    const boosted = shop.boosted.orderId;
    const noBoost = await afterBreaking(
      sales,
      (tx) => tx`DELETE FROM ledger_entries WHERE entry_group_id IN (
        SELECT id FROM ledger_entry_groups WHERE order_id = ${boosted} AND kind = 'boost')`,
    );
    expect(about(noBoost)).toMatchObject({ commission: [boosted] });
    expect(facts(noBoost.commission?.[0])).toMatchObject({ 'They earn': 1270, 'They have': 762 });
  });

  it('not_credited: nobody earns on an order that is nobody’s sale', async () => {
    const own = await afterBreaking(
      sales,
      (tx) => tx`
        UPDATE orders SET attribution = 'self_purchase', attribution_reasons = '{card}'
        WHERE id = ${shop.boosted.orderId}
      `,
    );
    expect(about(own)).toEqual({ not_credited: [shop.boosted.orderId] });
    expect(facts(own.not_credited?.[0])).toMatchObject({
      ...{ 'The order counts as': 'self purchase', 'Stands on streamers’ accounts': 1270 },
    });
    for (const line of ['commission', 'referral', 'boost']) {
      const found = await afterBreaking(sales, async (tx) => {
        const source = line === 'referral' ? await lineOf(shop.normal, 'commission') : null;
        await tx`
          INSERT INTO ledger_entries (entry_group_id, position, order_id, account_type, account_id, line,
            amount_cents, source_entry_id, available_at)
          SELECT id, 9, order_id, 'creator', ${maya.creatorId}, ${line}, 1, ${source}, now()
          FROM ledger_entry_groups WHERE order_id = ${shop.noCode.orderId} AND kind = 'sale'
        `;
      });
      expect(about(found).not_credited).toEqual([shop.noCode.orderId]);
    }
  });

  it('referral: the 5% is with whoever invited the streamer, and from their sale', async () => {
    const id = shop.referred.orderId;
    const other = await afterBreaking(
      sales,
      (tx) => tx`
        UPDATE ledger_entries SET account_id = ${maya.creatorId}
        WHERE order_id = ${id} AND line = 'referral'
      `,
    );
    expect(about(other)).toEqual({ referral: [id] });
    expect(facts(other.referral?.[0])).toEqual({
      ...{ Order: id, 'Invited by': bo.creatorId, 'They should have': 127, 'They have': 0 },
      ...{ 'Others have': 127 },
    });
    // Whoever invited the streamer lacks it.
    const kept = await afterBreaking(sales, async (tx) => {
      await tx`DELETE FROM ledger_entries WHERE order_id = ${id} AND line = 'referral'`;
      await change(shop.referred, 'platform_share', 127)(tx);
    });
    expect(about(kept)).toEqual({ referral: [id] });
    // Nobody had invited this one.
    const invented = await afterBreaking(sales, async (tx) => {
      await tx`
        INSERT INTO ledger_entries (entry_group_id, position, order_id, account_type, account_id, line,
          amount_cents, source_entry_id, available_at)
        SELECT entry_group_id, 9, order_id, 'creator', ${bo.creatorId}, 'referral', 127, id, available_at
        FROM ledger_entries WHERE id = ${await lineOf(shop.normal, 'commission')}
      `;
      await change(shop.normal, 'platform_share', -127)(tx);
    });
    expect(about(invented)).toEqual({ referral: [shop.normal.orderId] });
    expect(facts(invented.referral?.[0])).toMatchObject({
      'They should have': 0,
      'Others have': 127,
    });
    const astray = await afterBreaking(
      sales,
      async (tx) => tx`
        UPDATE ledger_entries SET source_entry_id = ${await lineOf(shop.normal, 'commission')}
        WHERE order_id = ${id} AND line = 'referral'
      `,
    );
    expect(about(astray)).toEqual({ referral: [id] });
    expect(facts(astray.referral?.[0])).toMatchObject({ 'Not from the commission': '1 lines' });
  });

  it('referral: a voided share has moved on within three hours, unless it was paid out', async () => {
    const { orderId } = shop.sentBack;
    const recruit = sales.sql`
      SELECT k.creator_id FROM orders o JOIN creator_codes k ON k.id = o.creator_code_id
      WHERE o.id = ${orderId}
    `;
    const voidedAgo = (hours: number) =>
      afterBreaking(
        sales,
        (tx) => tx`
          INSERT INTO referral_voids (referred_creator_id, reason, confirmed_by, at)
          SELECT (${recruit}), 'one person', ${bo.userId},
            ${sales.now}::timestamptz - make_interval(hours => ${hours})
        `,
      );
    expect(await voidedAgo(2)).toEqual({});
    const late = await voidedAgo(4);
    expect(about(late)).toEqual({ referral: [orderId] });
    expect(facts(late.referral?.[0])).toMatchObject({ 'They should have': 0, 'Others have': 127 });
    // It was paid out, and the bank has just sent the money back: it is moved with the next run.
    const items = (released: number) =>
      afterBreaking(sales, async (tx) => {
        await tx`
          UPDATE payouts SET status = 'failed', failure = 'returned', failed_at = now(), failure_reason = 'x'
          WHERE id IN (SELECT payout_id FROM payout_items
                       WHERE ledger_entry_id = ${await lineOf(shop.paidVoid, 'referral')})
        `;
        await tx`
          UPDATE payout_items SET released_at = ${sales.now}::timestamptz - make_interval(hours => ${released})
          WHERE ledger_entry_id = ${await lineOf(shop.paidVoid, 'referral')}
        `;
      });
    expect(await items(1)).toEqual({});
    expect(about(await items(4))).toEqual({ referral: [shop.paidVoid.orderId] });
  });

  it('boosts: a streamer has five at most, each with its place', async () => {
    const [five] = await sales.sql<{ id: string }[]>`
      SELECT creator_id AS id FROM creator_boosts WHERE order_id = ${shop.boosted.orderId}
    `;
    const sixth = await afterBreaking(
      sales,
      (tx) => tx`
        INSERT INTO ledger_entries (entry_group_id, position, order_id, account_type, account_id, line,
          amount_cents, available_at)
        SELECT entry_group_id, 9, order_id, 'creator', ${five?.id ?? ''}, 'boost', 0, now()
        FROM ledger_entries WHERE id = ${shop.normal.orderId} OR (order_id = ${shop.normal.orderId} AND position = 0)
      `,
    );
    expect(about(sixth).boosts).toEqual([five?.id]);
    expect(facts(sixth.boosts?.[0])).toEqual({
      ...{ Streamer: five?.id, 'Boosted sales': '6', 'Places taken': '5' },
    });
    const place = await afterBreaking(
      sales,
      (tx) => tx`DELETE FROM creator_boosts WHERE order_id = ${shop.boosted.orderId}`,
    );
    expect(about(place)).toMatchObject({ boosts: [five?.id] });
  });

  it('card_cost: the company bears the card fee of what went back, and of a second payment', async () => {
    const id = shop.refunded.orderId;
    const lost = await afterBreaking(
      sales,
      (tx) => tx`DELETE FROM ledger_entries WHERE order_id = ${id} AND line = 'unreturned_fee'`,
    );
    expect(about(lost)).toEqual({ card_cost: [id] });
    expect(facts(lost.card_cost?.[0])).toEqual({
      ...{ Order: id, 'Stripe kept': 159, 'The company bears': 0 },
    });
    const second = await afterBreaking(
      sales,
      (tx) => tx`
        UPDATE second_payments SET fee_cents = 175 WHERE payment_intent_id = ${secondPayment}
      `,
    );
    expect(about(second)).toEqual({ card_cost: [shop.twice.orderId] });
  });

  it('dispute_fee: the company bears what a dispute cost, less what came back', async () => {
    for (const [order, cost] of [
      [shop.lost, 1500],
      [shop.won, 0],
      [shop.twice, 1500],
    ] as const) {
      const found = await afterBreaking(
        sales,
        (tx) => tx`UPDATE disputes SET fee_cents = fee_cents + 5 WHERE order_id = ${order.orderId}`,
      );
      expect(about(found)).toEqual({ dispute_fee: [order.orderId] });
      expect(facts(found.dispute_fee?.[0])).toMatchObject({
        ...{ 'It cost': cost + 5, 'The company bears': cost },
      });
    }
  });

  it('moved_back: a refund and a dispute moved at Stripe what our books say', async () => {
    const [refund] = await sales.sql<{ id: string }[]>`
      SELECT stripe_refund_id AS id FROM refunds WHERE order_id = ${shop.refunded.orderId}
    `;
    const [failed] = await sales.sql<{ id: string }[]>`
      SELECT stripe_refund_id AS id FROM refunds WHERE order_id = ${shop.sentBack.orderId}
    `;
    const [lost] = await sales.sql<{ id: string }[]>`
      SELECT stripe_dispute_id AS id FROM disputes WHERE order_id = ${shop.lost.orderId}
    `;
    const read = (tx: postgres.TransactionSql, days: number) => tx`
      INSERT INTO stripe_balance_reads (read_to, finished_at)
      SELECT ${sales.now}::timestamptz + make_interval(days => ${days}), now()
    `;
    const right = await afterBreaking(sales, async (tx) => {
      await read(tx, 2);
      await movement(tx, refund?.id ?? '', { subject: 'refund', cents: -2699 });
      await movement(tx, failed?.id ?? '', { subject: 'refund', cents: -2699 });
      await movement(tx, failed?.id ?? '', { subject: 'refund', cents: 2699 });
      await movement(tx, lost?.id ?? '', { subject: 'dispute', cents: -2699 });
    });
    expect(right).toEqual({});
    const wrong = (days: number) =>
      afterBreaking(sales, async (tx) => {
        await read(tx, days);
        await movement(tx, refund?.id ?? '', { subject: 'refund', cents: -2698 });
        // It went out at Stripe, and our row says that it came back.
        await movement(tx, failed?.id ?? '', { subject: 'refund', cents: -2699 });
        await movement(tx, lost?.id ?? '', { subject: 'dispute', cents: -100 });
      });
    // Either side may be a day behind.
    expect(await wrong(1)).toEqual({});
    const found = await wrong(2);
    expect(about(found)).toEqual({
      moved_back: [shop.refunded.orderId, shop.sentBack.orderId, shop.lost.orderId].sort(),
    });
    const of = (order: SeededOrder) =>
      facts(found.moved_back?.find(({ id }) => id === order.orderId));
    expect(of(shop.sentBack)).toMatchObject({ 'In our books': 0, 'At Stripe': -2699 });
    expect(of(shop.lost)).toMatchObject({ 'In our books': -2699, 'At Stripe': -100 });
  });

  it('taken_twice: no more goes back of a payment than was paid', async () => {
    const id = shop.refunded.orderId;
    const dispute = (order: string, second: string | null) => (tx: postgres.TransactionSql) => tx`
      INSERT INTO disputes (order_id, second_payment_id, stripe_dispute_id, status, amount_cents, taken_cents)
      VALUES (${order}, ${second}, ${`du_${randomUUID()}`}, 'lost', 2699, 2699)
    `;
    const found = await afterBreaking(sales, dispute(id, null));
    expect(about(found)).toEqual({ taken_twice: [id] });
    expect(facts(found.taken_twice?.[0])).toMatchObject({
      ...{ Paid: 2699, Refunded: 2699, 'Taken by the bank': 2699 },
    });
    const second = await afterBreaking(sales, dispute(shop.twice.orderId, secondPayment));
    expect(about(second)).toEqual({ taken_twice: [shop.twice.orderId] });
    // By its own rate a bank can take some cents more than was paid. That is once, and not twice.
    const { orderId } = shop.normal;
    const more = (cents: number) =>
      afterBreaking(
        sales,
        (tx) => tx`
          INSERT INTO disputes (order_id, stripe_dispute_id, status, amount_cents, taken_cents)
          VALUES (${orderId}, 'du_more', 'lost', ${cents}, ${cents})
        `,
      );
    expect(about(await more(2731))).not.toHaveProperty('taken_twice');
    expect(about(await more(3239))).toHaveProperty('taken_twice', [orderId]);
  });

  it('payout: a payout is the sum of its lines, all of one streamer, and one that failed gave them back', async () => {
    const more = await afterBreaking(
      sales,
      (tx) => tx`UPDATE payouts SET amount_cents = amount_cents + 1 WHERE id = ${payoutId}`,
    );
    expect(about(more)).toEqual({ payout: [payoutId] });
    expect(facts(more.payout?.[0])).toEqual({
      ...{ Payout: payoutId, Pays: 128, 'Its lines come to': 127 },
    });
    const stranger = await afterBreaking(
      sales,
      (tx) => tx`UPDATE payouts SET creator_id = ${maya.creatorId} WHERE id = ${payoutId}`,
    );
    expect(facts(stranger.payout?.[0])).toMatchObject({ 'Lines of others': '1' });
    const loose = await afterBreaking(
      sales,
      (tx) => tx`UPDATE payout_items SET released_at = now() WHERE payout_id = ${payoutId}`,
    );
    expect(about(loose)).toEqual({ payout: [payoutId] });
    expect(facts(loose.payout?.[0])).toMatchObject({ 'Lines not where they should be': '1' });
  });

  it('say of an order that has several of a kind no more than the first', async () => {
    const { orderId, chargeId } = shop.normal;
    const found = await afterBreaking(sales, async (tx) => {
      for (let i = 1; i <= 20; i += 1) {
        await movement(tx, chargeId, { subject: 'payment', cents: 3000 + i });
      }
    });
    expect(about(found)).toEqual({ charged: [orderId] });
    expect(found.charged?.[0]?.facts).toHaveLength(1 + 5 * 3);
  });
});

/** Stripe's message that a payment was made, with what it says of the amounts. */
const message = (
  tx: postgres.TransactionSql,
  paymentIntent: string | null,
  session: Record<string, postgres.JSONValue>,
) => tx`
  INSERT INTO stripe_events (event_id, type, payload)
  VALUES (${`evt_${randomUUID()}`}, 'checkout.session.completed',
    ${tx.json({ data: { object: { payment_intent: paymentIntent, ...session } } })})
`;
