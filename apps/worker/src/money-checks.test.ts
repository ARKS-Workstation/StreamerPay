import { decideQueueItem, runMoneyChecks, type Incident } from '@sp/db';
import { payOut, seedStreamer, type SeededStreamer } from '@sp/db/fixtures';
import { createLogger } from '@sp/domain';
import { stripeClient } from '@sp/integrations/stripe';
import { beforeAll, describe, expect, it } from 'vitest';

import { clearingJob } from './clearing';
import type { JobContext } from './jobs';
import { checkMoney, moneyCheckJobs, type MoneyCheckDeps } from './money-checks';
import { readStripeBalance } from './stripe-balance';
import { useShop, type Shop, type ShopOrder } from './test-shop';

const ORIGIN = 'https://streamerpay.example';

const depsOf = (shop: Shop): MoneyCheckDeps => ({
  ...{ sql: shop.app, alerter: shop.alerter, origin: ORIGIN, clock: () => shop.now },
});
const readBalance = (shop: Shop) =>
  readStripeBalance({
    ...{ sql: shop.app, stripe: stripeClient(shop.standIn.settings), clock: () => shop.now },
  });
const waiting = async (shop: Shop) =>
  (await shop.queueItems())
    .filter(({ kind, status }) => kind === 'invariant' && status === 'open')
    .map(({ subject }) => subject);

/** Changes what no rule of the database lets anybody change. */
const force = (shop: Shop, sql: string, values: string[] = []) =>
  shop.sql.begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    await tx.unsafe(sql, values);
  });

/**
 * The store as Stripe and its buyers make it, by the handlers that run in production: whatever can
 * happen to a payment has happened, and Stripe's own list of what it moved is there to compare with.
 */
describe('a store in which everything happened (plan 5.7)', () => {
  const shop = useShop();
  let maya: SeededStreamer;

  const sale = async (payment = {}, order = {}): Promise<ShopOrder & { chargeId: string }> => {
    const made = await shop.order(order);
    const { id } = shop.standIn.pay(made.checkoutId, payment);
    await shop.hearAll();
    return { ...made, chargeId: id };
  };
  const looks = async () => ({
    ...(await checkMoney(depsOf(shop), 'all')),
    waiting: await waiting(shop),
  });

  beforeAll(async () => {
    shop.now = new Date('2027-01-04T10:00:00Z');
    const bo = await seedStreamer(shop.sql, 'bo_checks');
    maya = await seedStreamer(shop.sql, 'maya_checks', { invitedBy: bo });
    const { code } = maya;
    // Tax on top of the price; the VAT on Stripe's fee, which is not the card's; another currency.
    await sale({ taxCents: 480 }, { code });
    await sale({
      fees: [
        { type: 'stripe_fee', amount: 201, description: 'Stripe processing fees' },
        { type: 'tax', amount: 40, description: 'VAT' },
      ],
    });
    shop.standIn.settlement = { currency: 'sek', rate: 10.37 };
    const abroad = await sale({}, { code });
    shop.standIn.refund(abroad.chargeId);
    const kronor = await sale({}, { code });
    shop.standIn.dispute(kronor.chargeId);
    await shop.hearAll();
    shop.standIn.settlement = null;
    // Money that goes back, all of it and a part, and that comes to us again.
    const [all, part, back, won, lost, warned] = [
      await sale({}, { code }),
      await sale({}, { code }),
      await sale({}, { code }),
      await sale({}, { code }),
      await sale({}, { code }),
      await sale({}, { code }),
    ];
    shop.standIn.refund(all.chargeId);
    shop.standIn.refund(part.chargeId, { amount: 700 });
    const [failing, winning] = [
      shop.standIn.refund(back.chargeId),
      shop.standIn.dispute(won.chargeId),
    ];
    shop.standIn.loseDispute(shop.standIn.dispute(lost.chargeId).id);
    shop.standIn.warn(warned.chargeId);
    await shop.hearAll();
    // We had taken both sales back when these came.
    shop.standIn.failRefund(failing.id);
    shop.standIn.winDispute(winning.id);
    await shop.hearAll();
    // Two payments for one order, of which the second goes back.
    const twice = await shop.order({ code });
    shop.standIn.pay(twice.checkoutId);
    const second = shop.standIn.pay(await shop.page(twice, 2));
    await shop.hearAll();
    shop.standIn.refund(second.id);
    await shop.hearAll();
    // And two orders for one game: the buyer paid for the second, and then for the first after all.
    const first = await shop.order({ code });
    await shop.sql`UPDATE orders SET status = 'expired' WHERE id = ${first.orderId}`;
    const next = await shop.order({ code, buyer: { userId: first.buyerUserId } });
    shop.standIn.pay(next.checkoutId);
    await shop.hearAll();
    shop.standIn.refund(shop.standIn.pay(first.checkoutId).id);
    await shop.hearAll();
    // A payment of which Stripe has not said the fee, and a page that nobody paid on.
    await sale({ settleLater: true }, { code });
    shop.standIn.expire((await shop.order()).checkoutId);
    await shop.hearAll();
    // Their own purchase, and a risky one.
    await sale({}, { code, buyer: { userId: maya.userId } });
    await sale({ riskLevel: 'elevated' }, { code });
    shop.standIn.accountFee(12);
    shop.standIn.payout(5000);

    // The refund window is over, and the first five sales pay half.
    shop.later(15);
    const context = { ...shop.context, signal: new AbortController().signal } as JobContext;
    await clearingJob(shop.app, () => shop.now).handler({}, context);
    const [line] = await shop.sql<{ id: string }[]>`
      SELECT id FROM ledger_entries WHERE account_id = ${bo.creatorId} AND line = 'referral'
      ORDER BY id LIMIT 1
    `;
    await payOut(shop.sql, bo.creatorId, [line?.id ?? '']);
    await readBalance(shop);
    shop.later(3);
    await readBalance(shop);
  }, 120_000);

  it('finds nothing wrong, every night and every hour', async () => {
    const [had] = await shop.sql<{ boosts: number; movements: number; kinds: number }[]>`
      SELECT (SELECT count(*)::int FROM creator_boosts) AS boosts,
        (SELECT count(*)::int FROM stripe_balance_transactions) AS movements,
        (SELECT count(DISTINCT kind)::int FROM ledger_entry_groups) AS kinds
    `;
    expect(had).toEqual({ boosts: 5, movements: expect.any(Number), kinds: 7 });
    expect(had?.movements).toBeGreaterThan(25);
    expect(await looks()).toMatchObject({ faults: 0, opened: 0, failed: [], waiting: [] });
    expect(await checkMoney(depsOf(shop), 'changed')).toMatchObject({ faults: 0, failed: [] });
    expect(shop.alerts).toEqual([]);
  });

  it('says once what does not go with what Stripe says, and is quiet once it does', async () => {
    const { orderId, chargeId } = await sale({ taxCents: 100 }, { code: maya.code });
    await readBalance(shop);
    const told: Incident[] = shop.alerts;
    expect(await looks()).toMatchObject({ faults: 0 });

    // As if Stripe had listed other amounts than it told us as the payment came in.
    const change = (total: number, fee: number) =>
      force(
        shop,
        'UPDATE stripe_balance_transactions SET cents = $1, card_fee_cents = $2 WHERE source_id = $3',
        [String(total), String(fee), chargeId],
      );
    const [was] = await shop.sql<{ cents: string; fee: string }[]>`
      SELECT cents, card_fee_cents AS fee FROM stripe_balance_transactions WHERE source_id = ${chargeId}
    `;
    await change(1, 2);
    const wrong = [`invariant:charged:${orderId}`, `invariant:card_fee:${orderId}`];
    expect(await looks()).toMatchObject({ faults: 2, opened: 2, waiting: wrong });
    expect(told.map(({ key, title }) => ({ key, title }))).toEqual([
      {
        key: 'ledger_check:charged',
        title: 'Ledger check: What Stripe charged is not what our books say',
      },
      {
        key: 'ledger_check:card_fee',
        title: 'Ledger check: The card fee of an order is not what Stripe took',
      },
    ]);
    expect(told[0]?.detail).toEqual({
      ...{
        found: 1,
        orders: [orderId],
        what: expect.stringContaining('Open the payment in Stripe'),
      },
      look: `${ORIGIN}/console/reconciliation`,
    });
    // Once: neither the next hour nor the next night says it again.
    for (const run of ['changed', 'all', 'changed'] as const) {
      shop.later(0, 1);
      expect(await checkMoney(depsOf(shop), run)).toMatchObject({ faults: 2, opened: 0 });
    }
    expect(told).toHaveLength(2);

    await change(Number(was?.cents), Number(was?.fee));
    expect(await checkMoney(depsOf(shop), 'changed')).toMatchObject({ faults: 0, cleared: 2 });
    expect(await waiting(shop)).toEqual([]);
    expect(await shop.alerter.open(['ledger_check:'])).toEqual([]);
    // Another time is another incident.
    await change(1, Number(was?.fee));
    await checkMoney(depsOf(shop), 'all');
    expect(told.map(({ key }) => key)).toEqual([
      ...['ledger_check:charged', 'ledger_check:card_fee', 'ledger_check:charged'],
    ]);
    await change(Number(was?.cents), Number(was?.fee));
    await checkMoney(depsOf(shop), 'all');
  });

  it('says what a refund and a dispute took together, until a founder has seen it', async () => {
    const order = await sale({}, { code: maya.code });
    shop.standIn.refund(order.chargeId);
    await shop.hearAll();
    // The bank takes the money of a payment that we had refunded.
    shop.standIn.dispute(order.chargeId);
    await shop.hearAll();
    const subject = `invariant:taken_twice:${order.orderId}`;
    expect(await looks()).toMatchObject({ opened: 1, waiting: [subject] });
    expect((await shop.alerter.open(['ledger_check:'])).map(({ key }) => key)).toEqual([
      'ledger_check:taken_twice',
    ]);
    const [founder] = await shop.sql<{ id: string }[]>`
      WITH person AS (
        INSERT INTO users (email, email_normalized) VALUES ('ada@x.test', 'ada@x.test') RETURNING id
      )
      INSERT INTO founders (user_id) SELECT id FROM person RETURNING user_id AS id
    `;
    const [item] = await shop.sql<{ id: string }[]>`
      SELECT id FROM founder_queue_items WHERE subject = ${subject}
    `;
    await decideQueueItem(shop.app, item?.id ?? '', {
      ...{ founderId: founder?.id ?? '', decision: 'accept', reason: 'Lost.', now: shop.now },
    });
    expect(await looks()).toMatchObject({ faults: 0, opened: 0, waiting: [] });
    expect(await shop.alerter.open(['ledger_check:'])).toEqual([]);
  });

  it('closes what only one side had, once both have it', async () => {
    const unmatched = async () =>
      (await shop.queueItems())
        .filter(({ kind, status }) => kind === 'reconciliation' && status === 'open')
        .map(({ subject }) => subject);
    const before = await unmatched();
    // A refund of which we hear nothing for a day, and a payment that Stripe lists late.
    const [refunded, paid] = [await sale(), await sale()];
    const refund = shop.standIn.refund(refunded.chargeId);
    const late = shop.news();
    const entries = [...shop.standIn.transactions];
    const [payment] = entries.filter(([, { source }]) => source === paid.chargeId);
    if (!payment) throw new Error('no movement');
    shop.standIn.transactions.delete(payment[0]);
    shop.later(1, 1);
    await readBalance(shop);
    const [movement] = entries.filter(([, { source }]) => source === refund.id);
    const alone = [`stripe:${movement?.[0]}`, `order:${paid.orderId}`];
    expect((await unmatched()).filter((subject) => !before.includes(subject))).toEqual(alone);
    expect(await checkMoney(depsOf(shop), 'changed')).toMatchObject({ matched: 0 });

    for (const event of late) await shop.hear(event);
    expect(await checkMoney(depsOf(shop), 'changed')).toMatchObject({ matched: 1, faults: 0 });
    shop.standIn.transactions.set(...payment);
    await readBalance(shop);
    expect(await checkMoney(depsOf(shop), 'changed')).toMatchObject({ matched: 1, faults: 0 });
    expect(await unmatched()).toEqual(before);
  });

  it('runs hourly over what has changed and nightly over everything, and logs no order', async () => {
    const jobs = moneyCheckJobs(depsOf(shop));
    expect(jobs.map(({ name, cron }) => ({ name, cron }))).toEqual([
      { name: 'order-checks', cron: '22 * * * *' },
      { name: 'ledger-checks', cron: '43 5 * * *' },
    ]);
    const lines: string[] = [];
    const log = createLogger({ level: 'info' }, { write: (line: string) => void lines.push(line) });
    const context = {
      ...{ requestId: 'r', jobId: 'j', retryCount: 0, log },
      signal: new AbortController().signal,
    };
    const { orderId } = await sale({}, { code: maya.code });
    await force(
      shop,
      `UPDATE ledger_entries SET amount_cents = 1 WHERE order_id = $1 AND line = 'commission'`,
      [orderId],
    );
    for (const { handler } of jobs) await handler({} as never, context);
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(JSON.parse(line)).toMatchObject({ msg: 'the money does not add up', faults: 4 });
      expect(line).not.toContain(orderId);
    }
    const [all] = await shop.sql<{ orders: number }[]>`SELECT count(*)::int AS orders FROM orders`;
    const [hourly, nightly] = lines.map((line) => JSON.parse(line) as { orders: number });
    expect(nightly?.orders).toBe(all?.orders);
    expect(hourly?.orders).toBeLessThanOrEqual(all?.orders ?? 0);
  });

  it('fails the job when a check cannot be made, so that the founders hear of that', async () => {
    const broken = await runMoneyChecks(shop.app, {
      run: 'all',
      clock: () => shop.now,
      find: async () => {
        throw new Error('no such table');
      },
    });
    expect(broken.failed.length).toBeGreaterThan(10);
    const [job] = moneyCheckJobs(depsOf(shop));
    await shop.sql`ALTER TABLE creator_boosts RENAME TO boosts_gone`;
    const lines: string[] = [];
    const log = createLogger({ level: 'info' }, { write: (line: string) => void lines.push(line) });
    try {
      const context = {
        ...{ requestId: 'r', jobId: 'j', retryCount: 0, log },
        signal: new AbortController().signal,
      };
      await expect(job?.handler({} as never, context)).rejects.toThrow(
        '2 ledger checks could not be made',
      );
    } finally {
      await shop.sql`ALTER TABLE boosts_gone RENAME TO creator_boosts`;
    }
    expect(lines.filter((line) => line.includes('a check broke'))).toHaveLength(2);
  });
});
