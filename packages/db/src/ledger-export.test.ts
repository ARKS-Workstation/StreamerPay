import { randomUUID } from 'node:crypto';

import { LEDGER_AMOUNTS, type DayRange, type LedgerAmounts, type LedgerRow } from '@sp/domain';
import { beforeAll, describe, expect, it } from 'vitest';

import { payOut, type SeededOrder, type SeededStreamer } from './fixtures';
import { insertEntryGroup } from './ledger';
import { ledgerRows, ledgerTotals, NO_PUBLISHER, WHOLE_PLATFORM } from './ledger-export';
import { foundOwnPurchase } from './own-purchases';
import { recordSecondPayment } from './second-payments';
import { settleOrder } from './settlement';
import { settledCharge } from './test-helpers';
import { useSales } from './test-sales';

const NOTHING = Object.fromEntries(LEDGER_AMOUNTS.map(([amount]) => [amount, 0n])) as Record<
  keyof LedgerAmounts,
  bigint
>;
const range = (from: string, to: string): DayRange => ({ from, to });
const EVER = range('2027-01-01', '2027-06-30');

describe('the ledger for the accountant (plan 5.7)', () => {
  const sales = useSales();
  let bo: SeededStreamer;
  let maya: SeededStreamer;
  const sold = {} as Record<
    'normal' | 'referred' | 'cozy' | 'refunded' | 'won' | 'own',
    SeededOrder
  >;

  const on = (time: string) => {
    sales.now = new Date(`2027-${time}:00Z`);
  };
  /** Dates the postings for an order but its sale, which a posting has from the database's own clock. */
  const date = (order: SeededOrder | null, kinds: readonly string[]) =>
    sales.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        UPDATE ledger_entry_groups SET created_at = ${sales.now}
        WHERE order_id IS NOT DISTINCT FROM ${order?.orderId ?? null}::uuid AND kind = ANY (${[...kinds]})
      `;
    });
  /** What Stripe moved for a refund or a dispute. */
  const moved = (subject: 'refund' | 'dispute', source: string, cents: number, dollars = true) =>
    sales.app`
      INSERT INTO stripe_balance_transactions (id, type, reporting_category, subject, source_id, currency,
        exchange_rate, amount, fee, net, cents, created_at)
      VALUES (${`txn_${randomUUID()}`}, ${subject}, ${subject}, ${subject}, ${source},
        ${dollars ? 'usd' : 'sek'}, NULL, ${dollars ? cents : cents * 10}, 0, ${cents},
        ${dollars ? cents : null}, ${sales.now})
    `;
  const taxOf = (stripeId: string, tax: number) =>
    sales.sql`UPDATE refunds SET tax_cents = ${tax} WHERE stripe_refund_id = ${stripeId}`;
  const totals = async (days: DayRange) =>
    Object.fromEntries(
      (await ledgerTotals(sales.app, days)).map(({ publisher, amounts }) => [publisher, amounts]),
    );
  const rows = async (days: DayRange): Promise<LedgerRow[]> => {
    const all: LedgerRow[] = [];
    for await (const day of ledgerRows(sales.app, days)) all.push(...day);
    return all;
  };

  beforeAll(async () => {
    // Somebody else's game, whose owner has a name that a spreadsheet would run.
    await sales.sql`
      WITH other AS (INSERT INTO publishers (name) VALUES ('=Nord, "AB"') RETURNING id)
      UPDATE games SET publisher_id = other.id FROM other WHERE slug = 'cozy'
    `;
    [bo, maya] = [await sales.streamer(), await sales.streamer()];
    const invited = await sales.streamer(bo);
    on('01-04T00:00');
    sold.normal = await sales.sale({ code: maya.code });
    on('01-31T23:59');
    sold.referred = await sales.sale({ code: invited.code, taxCents: 250n });
    sold.cozy = await sales.sale({ code: maya.code, game: 'cozy', fee: 71n });
    on('02-01T00:00');
    sold.refunded = await sales.sale({ code: invited.code, taxCents: 300n, taxInPrice: true });
    sold.won = await sales.sale({ code: maya.code });
    sold.own = await sales.sale({ code: invited.code });
    // Its card fee is not known yet.
    await sales.paid({ taxCents: 100n });

    on('02-10T12:00');
    for (const order of [sold.normal, sold.refunded, sold.own]) {
      await sales.boost(order);
      await date(order, ['boost']);
    }
    // A part goes back, then the rest; a bank takes the money of another, and we win.
    on('02-11T09:00');
    const part = await sales.refund(sold.refunded, { cents: 700n });
    await moved('refund', part.stripeId, -700);
    await taxOf(part.stripeId, 78);
    await sales.settle(sold.refunded);
    on('03-02T09:00');
    const rest = await sales.refund(sold.refunded, { cents: 1999n });
    await moved('refund', rest.stripeId, -1999);
    await taxOf(rest.stripeId, 222);
    await sales.settle(sold.refunded);
    await date(sold.refunded, ['refund']);
    const dispute = await sales.dispute(sold.won);
    await moved('dispute', dispute, -2699);
    await sales.settle(sold.won);
    await date(sold.won, ['dispute_withdrawn']);
    await sales.app.begin((tx) => foundOwnPurchase(tx, sold.own.orderId, ['card'], sales.now));
    await date(sold.own, ['reattribution']);

    on('04-05T09:00');
    await sales.dispute(sold.won, { id: dispute, status: 'won', taken: false, returned: 1500n });
    await moved('dispute', dispute, 2699);
    await sales.settle(sold.won);
    await date(sold.won, ['dispute_reinstated']);
    // The bank could not accept a refund, and Stripe says nothing in dollars about either half.
    const back = await sales.refund(sold.cozy);
    await taxOf(back.stripeId, 0);
    await moved('refund', back.stripeId, -899, false);
    await moved('refund', back.stripeId, 899, false);
    await sales.sentBack(back);
    // So a founder paid it back by hand.
    await sales.sql`
      INSERT INTO refunds (order_id, amount_cents, tax_cents, path, reason, status, created_at)
      VALUES (${sold.cozy.orderId}, 899, 0, 'external', 'paid_another_way', 'succeeded', ${sales.now})
    `;
    await sales.settle(sold.cozy);
    await date(sold.cozy, ['refund']);

    // Paid twice, and the second payment is not back yet; and what our bank charged for a payout.
    on('05-06T07:08');
    const charge = `ch_${randomUUID().slice(0, 13)}`;
    await sales.app.begin((tx) =>
      recordSecondPayment(tx, {
        ...{ orderId: sold.normal.orderId, paymentIntentId: 'pi_second', chargeId: charge },
        ...{ totalCents: 2699n, taxCents: 0n, paidAt: sales.now },
      }),
    );
    const of = settledCharge({ ...sold.normal, chargeId: charge }, 159n);
    await settleOrder({ sql: sales.app, clock: () => sales.now }, sold.normal.orderId, of);
    await sales.app.begin((tx) =>
      insertEntryGroup(tx, {
        ...{ key: 'bank_return_fee:one', kind: 'cost' },
        lines: [
          {
            ...{ accountType: 'company_cost', line: 'bank_return_fee' },
            ...{ amountCents: -500n, availableAt: sales.now },
          },
        ],
      }),
    );
    await date(sold.normal, ['cost']);
    await date(null, ['cost']);
    // A free copy moved nothing.
    await sales.sql.begin(async (tx) => {
      const free = await sales.paid({ status: 'created' });
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        UPDATE orders SET status = 'paid', paid_at = ${sales.now}, attribution = 'free_copy', tax_cents = 0,
          total_cents = 0, fee_cents = 0, n_cents = 0, unsettled_since = NULL WHERE id = ${free.orderId}
      `;
    });
  }, 60_000);

  it('adds up a month for each publisher, and for the whole platform', async () => {
    // Three sales, one of them somebody else's game: 899 less 71 for the card leaves 828.
    expect(await totals(range('2027-01-01', '2027-01-31'))).toEqual({
      '=Nord, "AB"': {
        ...{ ...NOTHING, charged: 899n, cardFees: 71n, commission: 248n, publisher: 539n },
        platform: 41n,
      },
      'Founding group': {
        ...{ ...NOTHING, charged: 2699n + 2949n, tax: 250n, cardFees: 318n },
        ...{ commission: 1524n, referrals: 127n, publisher: 3302n, platform: 127n },
      },
      [WHOLE_PLATFORM]: {
        ...{ ...NOTHING, charged: 6547n, tax: 250n, cardFees: 389n },
        ...{ commission: 1772n, referrals: 127n, publisher: 3841n, platform: 168n },
      },
    });
  });

  it('counts a sale on the day it was paid, and what became of it on the day that it did', async () => {
    const group = async (from: string, to: string) =>
      (await totals(range(from, to)))['Founding group'];
    // N is 2240 with the tax in the price: 672 for the streamer, 112 for whoever invited them.
    expect(await group('2027-02-01', '2027-02-01')).toEqual({
      ...{ ...NOTHING, charged: 3n * 2699n + 3099n, tax: 400n, cardFees: 477n },
      ...{ commission: 2n * 762n + 672n, referrals: 127n + 112n, platform: 127n },
      publisher: 2n * 1651n + 1456n,
    });
    expect(await group('2027-02-02', '2027-02-28')).toEqual({
      ...{ ...NOTHING, refunds: -700n, tax: -78n },
      ...{ boosts: 508n + 448n + 508n, publisher: -508n - 448n - 508n },
    });
    // All of the one is back, the bank has the other, and the third was the streamer's own.
    expect(await group('2027-03-02', '2027-03-02')).toEqual({
      ...{ ...NOTHING, refunds: -1999n, tax: -222n, disputes: -2699n },
      ...{ commission: -672n - 762n - 762n, boosts: -448n - 508n, referrals: -112n - 127n },
      ...{ publisher: -1008n - 1651n + 1270n, platform: -127n + 127n },
      costs: -159n - 159n - 1500n,
    });
    expect(await group('2027-04-05', '2027-04-05')).toEqual({
      ...{ ...NOTHING, disputes: 2699n, commission: 762n, publisher: 1651n, platform: 127n },
      costs: 159n + 1500n,
    });
  });

  it('knows money that came back, that a founder paid by hand, and that has no order', async () => {
    const april = await totals(range('2027-04-05', '2027-04-05'));
    // It left, came back, and was paid back by hand: 899 in the end.
    expect(april['=Nord, "AB"']).toEqual({
      ...{ ...NOTHING, refunds: -899n, commission: -248n, publisher: -539n, platform: -41n },
      costs: -71n,
    });
    const may = await totals(range('2027-05-06', '2027-05-06'));
    expect(may).toEqual({
      'Founding group': { ...NOTHING, charged: 2699n, cardFees: 159n, costs: -159n },
      [NO_PUBLISHER]: { ...NOTHING, costs: -500n },
      [WHOLE_PLATFORM]: { ...NOTHING, charged: 2699n, cardFees: 159n, costs: -659n },
    });
    expect(Object.keys(may)).toEqual(['Founding group', NO_PUBLISHER, WHOLE_PLATFORM]);
  });

  it('comes to what the ledger has on each account, and what the orders were charged', async () => {
    const all = (await totals(EVER))[WHOLE_PLATFORM] ?? NOTHING;
    const [ledger] = await sales.sql<Record<string, string>[]>`
      SELECT sum(amount_cents) FILTER (WHERE account_type = 'creator') AS streamers,
        sum(amount_cents) FILTER (WHERE account_type = 'publisher') AS publisher,
        sum(amount_cents) FILTER (WHERE account_type = 'platform') AS platform,
        sum(amount_cents) FILTER (WHERE account_type = 'company_cost') AS costs
      FROM ledger_entries
    `;
    expect({
      streamers: all.commission + all.boosts + all.referrals,
      ...{ publisher: all.publisher, platform: all.platform, costs: all.costs },
    }).toEqual(
      Object.fromEntries(
        Object.entries(ledger ?? {}).map(([name, cents]) => [name, BigInt(cents)]),
      ),
    );
    const [orders] = await sales.sql<{ charged: string; tax: string; fees: string }[]>`
      SELECT sum(total) AS charged, sum(tax) AS tax, sum(fee) AS fees FROM (
        SELECT total_cents AS total, tax_cents AS tax, coalesce(fee_cents, 0) AS fee FROM orders
        WHERE paid_at IS NOT NULL
        UNION ALL SELECT total_cents, tax_cents, coalesce(fee_cents, 0) FROM second_payments
      ) paid
    `;
    // Of the tax, 300 went back.
    expect([all.charged, all.tax + 300n, all.cardFees].map(String)).toEqual([
      ...[orders?.charged, orders?.tax, orders?.fees],
    ]);
  });

  it('has every posting in a line of its own, which add up to the totals', async () => {
    const lines = await rows(EVER);
    for (const days of [
      EVER,
      range('2027-01-31', '2027-02-01'),
      range('2027-02-11', '2027-04-05'),
      range('2027-06-01', '2027-06-30'),
    ]) {
      const some = await rows(days);
      const sum = { ...NOTHING };
      for (const { amounts } of some) {
        for (const [amount] of LEDGER_AMOUNTS) sum[amount] += amounts[amount];
      }
      expect((await totals(days))[WHOLE_PLATFORM]).toEqual(sum);
      expect(some.every(({ at }) => at >= new Date(`${days.from}T00:00:00Z`))).toBe(true);
    }
    expect(lines.map(({ at }) => at)).toEqual(
      lines.map(({ at }) => at).sort((a, b) => a.getTime() - b.getTime()),
    );
    const about = ({ orderId }: SeededOrder) =>
      lines.filter((line) => line.orderId === orderId).map(({ what }) => what);
    expect(about(sold.refunded)).toEqual([
      ...['Sale', 'Launch boost', 'Refund', 'Refund', 'Sale taken back: refund'],
    ]);
    expect(about(sold.won)).toEqual([
      ...['Sale', 'Dispute', 'Sale taken back: dispute', 'Dispute: money back'],
      'Sale put back: dispute won',
    ]);
    expect(about(sold.own)).toEqual(['Sale', 'Launch boost', 'Streamer’s own purchase']);
    expect(about(sold.cozy)).toEqual([
      ...['Sale', 'Refund', 'Refund by hand', 'Refund came back', 'Sale taken back: refund'],
    ]);
    expect(about(sold.normal)).toEqual(['Sale', 'Launch boost', 'Company cost', 'Second payment']);
    const [first] = lines;
    expect(first).toMatchObject({
      ...{ what: 'Sale', publisher: 'Founding group', game: 'Horror game' },
      ...{ orderId: sold.normal.orderId, reference: sold.normal.paymentIntentId },
    });
    const fee = lines.find(({ reference }) => reference === 'bank_return_fee:one');
    expect(fee).toMatchObject({ what: 'Company cost', publisher: null, game: null, orderId: null });
    // Nobody is named: neither the buyers nor the streamers.
    expect(JSON.stringify(lines, (_, value) => String(value))).not.toMatch(/@|sells_/i);
  });

  it('gives an empty month one line, of nothing', async () => {
    expect(await totals(range('2027-06-01', '2027-06-30'))).toEqual({ [WHOLE_PLATFORM]: NOTHING });
    expect(await rows(range('2027-06-01', '2027-06-30'))).toEqual([]);
  });

  it('takes a payout for no posting: it moves nothing between accounts', async () => {
    const before = await totals(EVER);
    const [line] = await sales.sql<{ id: string }[]>`
      SELECT id FROM ledger_entries WHERE order_id = ${sold.normal.orderId} AND line = 'commission'
    `;
    await payOut(sales.sql, maya.creatorId, [line?.id ?? '']);
    expect(await totals(EVER)).toEqual(before);
  });

  it('refuses what is no range of days', async () => {
    for (const [from, to] of [
      ['2027-02-30', '2027-03-01'],
      ['2027-03-02', '2027-03-01'],
      ['', '2027-03-01'],
    ] as const) {
      await expect(ledgerTotals(sales.app, { from, to })).rejects.toThrow('no range of days');
      await expect(rows({ from, to })).rejects.toThrow('no range of days');
    }
  });
});
