import fc from 'fast-check';
import { runMoneyChecks } from '@sp/db';
import { seedStreamer } from '@sp/db/fixtures';
import { stripeClient } from '@sp/integrations/stripe';
import { describe, expect, it } from 'vitest';

import { sweepPayments } from './payments';
import { readStripeBalance } from './stripe-balance';
import { useShop, type StandInEvent } from './test-shop';

/** What can happen to a payment at Stripe, after it was made. */
const HAPPENINGS = [
  ...(['settles', 'part back', 'all back', 'refund fails'] as const),
  ...(['disputed', 'won', 'lost', 'warned', 'paid again'] as const),
];
type Happening = (typeof HAPPENINGS)[number];

describe('Stripe’s events, however they come (plan 6.4)', () => {
  const shop = useShop();
  let made = 0;

  /** An order that somebody pays, as the browser leaves it. */
  const paid = async (code?: string, settleLater = false) => {
    const order = await shop.order(code ? { code } : {});
    const charge = shop.standIn.pay(order.checkoutId, { settleLater });
    return { order, chargeId: charge.id, paidAgain: false };
  };
  type Payment = Awaited<ReturnType<typeof paid>>;
  const refundsOf = (chargeId: string) =>
    [...shop.standIn.refunds.values()].filter((refund) => refund.charge === chargeId);
  const disputeOf = (chargeId: string) =>
    [...shop.standIn.disputes.values()].find((dispute) => dispute.charge === chargeId);

  /** Lets it happen, if it can: Stripe refuses what makes no sense, and so does this. */
  async function happen(payment: Payment, what: Happening): Promise<void> {
    const { standIn } = shop;
    const { chargeId, order } = payment;
    const charge = standIn.charges.get(chargeId);
    if (!charge) throw new Error('no charge');
    const dispute = disputeOf(chargeId);
    const open = dispute !== undefined && !['won', 'lost'].includes(dispute.status);
    const left = charge.amount - charge.amount_refunded;
    if (what === 'settles') {
      if (!charge.balance_transaction) standIn.settle(chargeId);
    } else if (what === 'part back') {
      if (left > 700 && !dispute) standIn.refund(chargeId, { amount: 700 });
    } else if (what === 'all back') {
      if (left > 0 && !dispute) standIn.refund(chargeId);
    } else if (what === 'refund fails') {
      const [refund] = refundsOf(chargeId).filter(({ status }) => status === 'succeeded');
      if (refund) standIn.failRefund(refund.id);
    } else if (what === 'disputed') {
      if (left === charge.amount && !dispute) standIn.dispute(chargeId);
    } else if (what === 'won') {
      if (dispute && open) standIn.winDispute(dispute.id);
    } else if (what === 'lost') {
      if (dispute && open) standIn.loseDispute(dispute.id);
    } else if (what === 'warned') {
      standIn.warn(chargeId);
    } else if (!payment.paidAgain) {
      payment.paidAgain = true;
      standIn.pay(await shop.page(order, 2));
    }
  }

  /** Everything that the events can change, but for how often we looked. */
  async function everything(): Promise<Record<string, unknown[]>> {
    const tables = [
      ...['orders', 'entitlements', 'refunds', 'disputes', 'second_payments', 'messages'],
      ...['ledger_entry_groups', 'ledger_entries', 'hold_events', 'founder_queue_items'],
      ...['sale_events', 'funnel_events'],
    ];
    const all: Record<string, unknown[]> = {};
    for (const table of tables) {
      const rows = await shop.sql<{ row: unknown }[]>`
        SELECT to_jsonb(t) - 'sync_seq' - 'updated_at' AS row FROM ${shop.sql(table)} t
        ORDER BY to_jsonb(t) - 'sync_seq' - 'updated_at'
      `;
      all[table] = rows.map(({ row }) => row);
    }
    return all;
  }

  /** Three deliveries of each event. Two have names of their own, so that nobody skips them. */
  const thrice = (events: StandInEvent[], round: string): StandInEvent[] =>
    events.flatMap((event) => [
      event,
      { ...event, id: `${event.id}_${round}a` },
      { ...event, id: `${event.id}_${round}b` },
    ]);
  /** Delivers events in the order given, `atOnce` of them at a time, as the worker takes its jobs. */
  async function deliver(events: StandInEvent[], atOnce = 1): Promise<void> {
    for (let i = 0; i < events.length; i += atOnce) {
      await Promise.all(events.slice(i, i + atOnce).map((event) => shop.hear(event)));
    }
  }

  /** What an order must have come to, by what Stripe says of its payments in the end. */
  async function expectSettled({ order }: Payment): Promise<void> {
    const row = await shop.row(order.orderId);
    // Of two payments, the sale is of the one that we heard of first.
    const chargeId = String(row.stripe_charge_id);
    const charge = shop.standIn.charges.get(chargeId);
    const dispute = disputeOf(chargeId);
    if (!charge) throw new Error('no charge');
    const refunded = refundsOf(chargeId)
      .filter(({ status }) => status === 'succeeded')
      .reduce((sum, { amount }) => sum + amount, 0);
    const taken = dispute && dispute.status !== 'won' ? dispute.amount : 0;
    const gone = refunded + taken >= charge.amount;
    const ledger = await shop.ledger(order.orderId);
    const groups = async (kind: string) => {
      const [row] = await shop.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM ledger_entry_groups
        WHERE order_id = ${order.orderId} AND kind = ${kind}
      `;
      return row?.n ?? 0;
    };
    const taker = (await groups('refund')) + (await groups('dispute_withdrawn'));
    const putter = (await groups('refund_failed')) + (await groups('dispute_reinstated'));
    const about = { status: row.status, refunded, taken, ledger };
    // One allocation, and one reversal that stands exactly while the buyer has all of the money.
    expect({ ...about, sales: await groups('sale') }).toEqual({ ...about, sales: 1 });
    expect({ ...about, standing: taker - putter }).toEqual({ ...about, standing: gone ? 1 : 0 });
    const [left] = await shop.sql<{ cents: number }[]>`
      SELECT coalesce(sum(abs(remaining)), 0)::int AS cents FROM ledger_order_originals(${order.orderId})
    `;
    expect({ ...about, nothing: left?.cents === 0 }).toEqual({ ...about, nothing: gone });
    // Nobody but the company has anything but what a sale that stands gives them.
    const others = ledger.filter(([, , whose]) => whose !== 'company_cost');
    expect(others.reduce((sum, [, , , cents]) => sum + cents, 0)).toBe(
      gone ? 0 : Number(row.n_cents),
    );

    const status =
      refunded >= charge.amount
        ? 'refunded'
        : dispute?.status === 'lost'
          ? 'dispute_lost'
          : taken > 0
            ? 'disputed'
            : refunded > 0
              ? 'partially_refunded'
              : 'paid';
    expect({ ...about, status: row.status }).toEqual({ ...about, status });
    const has = { disputed: 'suspended', refunded: 'revoked', dispute_lost: 'revoked' };
    expect(await shop.licences(order.orderId)).toMatchObject([
      { status: has[status as keyof typeof has] ?? 'active' },
    ]);
    // One email about each thing, and none about the same thing twice.
    const keys = (await shop.mails(order.orderId)).map((mail) => mail.idempotency_key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.filter((key) => key.startsWith('receipt:')).length).toBeLessThanOrEqual(1);
  }

  /**
   * What the checks of the money find wrong with all of it (M2.34), beside Stripe's own list of what it
   * moved. Whatever happened, and in whatever order we heard of it, that is nothing.
   */
  async function wrongMoney() {
    const deps = { sql: shop.app, clock: () => shop.now };
    const stripe = stripeClient(shop.standIn.settings);
    await readStripeBalance({ ...shop.deps, stripe }, shop.context);
    const { faults, failed } = await runMoneyChecks(shop.app, { run: 'all', clock: deps.clock });
    return { faults, failed };
  }

  it('AT-09: each delivered three times, out of order, gives one allocation and one reversal', async () => {
    const { code } = await seedStreamer(shop.sql, `replays_${(made += 1)}`);
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.boolean(),
        fc.array(fc.constantFrom(...HAPPENINGS), { maxLength: 5 }),
        // How many of the events so far arrive before the next thing happens.
        fc.array(fc.nat(4), { minLength: 5, maxLength: 5 }),
        fc.integer({ min: 1, max: 4 }),
        fc.infiniteStream(fc.nat()),
        async (coded, settleLater, happenings, early, atOnce, dice) => {
          const roll = () => dice.next().value ?? 0;
          const shuffled = <T>(list: T[]): T[] =>
            list
              .map((item) => [roll(), item] as const)
              .sort(([a], [b]) => a - b)
              .map(([, item]) => item);
          await shop.hearAll();
          const payment = await paid(coded ? code : undefined, settleLater);
          const waiting = shop.news();
          const all = [...waiting];
          for (const [i, what] of happenings.entries()) {
            const now = shuffled(waiting).slice(0, early[i]);
            await deliver(now);
            for (const event of now) waiting.splice(waiting.indexOf(event), 1);
            shop.later(0, 1);
            await happen(payment, what);
            const news = shop.news();
            waiting.push(...news);
            all.push(...news);
          }
          await happen(payment, 'settles');
          await deliver(shuffled(thrice(waiting, 'x')), atOnce);
          // What our own answers brought about, such as the refund after a warning.
          for (let news = shop.news(); news.length > 0; news = shop.news()) {
            all.push(...news);
            await deliver(news);
          }
          // Stripe sends us no event when it has worked out a card fee.
          shop.later(0, 1);
          expect(await sweepPayments(shop.deps, shop.context)).toMatchObject({
            ...{ waiting: 0, unsent: 0, failed: 0 },
          });
          await expectSettled(payment);
          expect(await wrongMoney()).toEqual({ faults: 0, failed: [] });

          const before = await everything();
          await deliver(shuffled(thrice(all, 'y')), atOnce);
          expect(await everything()).toEqual(before);
        },
      ),
      { numRuns: 40 },
    );
  }, 240_000);

  it('replayed three times, all that ever came changes nothing any more', async () => {
    const bo = await seedStreamer(shop.sql, `replays_${(made += 1)}`);
    const maya = await seedStreamer(shop.sql, `replays_${(made += 1)}`, { invitedBy: bo });
    await shop.hearAll();
    const all: StandInEvent[] = [];
    const hear = async () => {
      for (let news = shop.news(); news.length > 0; news = shop.news()) {
        all.push(...news);
        await deliver(news, 4);
      }
    };
    /** What became of each order, the days between, and a page that nobody paid on. */
    const fates: Happening[][] = [
      [],
      ['all back'],
      ['part back', 'part back', 'all back'],
      ['part back'],
      ['all back', 'refund fails'],
      ['disputed', 'won'],
      ['disputed', 'lost'],
      ['warned'],
      ['paid again', 'disputed'],
    ];
    const orders = await Promise.all(
      fates.map(async (_, i) => paid([maya.code, bo.code, undefined][i % 3])),
    );
    const left = await shop.order({ code: maya.code });
    shop.standIn.expire(left.checkoutId);
    await hear();
    for (const step of [0, 1, 2]) {
      shop.later(5);
      for (const [i, fate] of fates.entries()) {
        const [order, what] = [orders[i], fate[step]];
        if (order && what) await happen(order, what);
      }
      await hear();
    }
    for (const order of orders) await expectSettled(order);
    expect(await wrongMoney()).toEqual({ faults: 0, failed: [] });
    expect((await shop.row(left.orderId)).status).toBe('expired');

    const before = await everything();
    expect(all.length).toBeGreaterThan(20);
    for (const round of ['1', '2', '3']) {
      await deliver([...thrice(all, round)].reverse(), 4);
      expect(await everything()).toEqual(before);
    }
    // And nothing waits, for us or for anybody else.
    shop.later(0, 1);
    expect(await sweepPayments(shop.deps, shop.context)).toMatchObject({
      ...{ changed: 0, settled: 0, waiting: 0, refunded: 0, unsent: 0, events: 0, failed: 0 },
    });
    expect(await everything()).toEqual(before);
  }, 120_000);
});
