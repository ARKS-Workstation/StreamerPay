import { decideQueueItem, liveEvidence } from '@sp/db';
import { seedStreamer } from '@sp/db/fixtures';
import { generateKeyEntry, parseKeyring } from '@sp/domain';
import { StripeApiError, stripeClient } from '@sp/integrations/stripe';
import { describe, expect, it } from 'vitest';

import { sweepPayments } from './payments';
import { readStripeBalance, type BalanceReading, type StripeBalanceDeps } from './stripe-balance';
import { useShop, type Shop, type ShopOrder } from './test-shop';

const DAY = 86_400_000;

const depsOf = (shop: Shop): StripeBalanceDeps => ({
  ...shop.deps,
  stripe: stripeClient(shop.standIn.settings),
});
const read = (shop: Shop): Promise<BalanceReading> => readStripeBalance(depsOf(shop), shop.context);
/** The requests for movements since the last time this was asked. */
const requests = (shop: Shop) => {
  const calls = shop.standIn.calls.filter(({ call }) => call.includes('balance_transactions'));
  shop.standIn.calls.length = 0;
  return calls.map(({ params }) => params);
};
const stored = async (shop: Shop) => {
  const rows = await shop.sql`SELECT id FROM stripe_balance_transactions ORDER BY id`;
  return rows.map(({ id }) => String(id));
};
const found = async (shop: Shop) =>
  (await shop.queueItems()).filter(({ kind }) => kind === 'reconciliation');
/** What an open item says of this moment. */
const byNow = async (shop: Shop, subject: string) => {
  const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
  const item = { kind: 'reconciliation', subject } as const;
  return (await liveEvidence({ sql: shop.app, sealing }, item)).map(({ text }) => text);
};
const LATE = 'Both sides have it: it only came late. This closes by itself within the hour.';
/** An order that was paid, and that we know of. */
const sale = async (shop: Shop, payment = {}): Promise<ShopOrder & { chargeId: string }> => {
  const order = await shop.order();
  const { id } = shop.standIn.pay(order.checkoutId, payment);
  await shop.hearAll();
  return { ...order, chargeId: id };
};

/** A payment page that somebody made in Stripe's dashboard, so that it has none of our metadata. */
const byHand = async (shop: Shop): Promise<string> => {
  const { checkoutId } = await shop.order();
  const session = shop.standIn.sessions.get(checkoutId);
  if (session) session.metadata = {};
  return checkoutId;
};

describe('reading what moved on our balance at Stripe (plan 5.7)', () => {
  const shop = useShop();

  it('stores every movement once, page by page, and starts two days before the last reading', async () => {
    for (let i = 0; i < 110; i += 1) shop.standIn.accountFee(3);
    const order = await sale(shop);
    shop.standIn.calls.length = 0;
    const first = shop.now;
    expect(await read(shop)).toEqual({ read: 111, stored: 111, found: 0, unmatched: 0 });
    expect(await stored(shop)).toEqual([...shop.standIn.transactions.keys()].sort());
    const [all, rest, ...more] = requests(shop);
    expect(all).toEqual({ limit: '100' });
    expect(rest).toEqual({ limit: '100', starting_after: expect.stringMatching(/^txn_/) });
    expect(more).toEqual([]);

    shop.later(1);
    shop.standIn.payout(2000);
    expect(await read(shop)).toEqual({ read: 112, stored: 1, found: 0, unmatched: 0 });
    expect(requests(shop)[0]).toEqual({
      limit: '100',
      created: { gte: String(Math.floor((first.getTime() - 2 * DAY) / 1000)) },
    });
    shop.later(4);
    expect(await read(shop)).toEqual({ read: 112, stored: 0, found: 0, unmatched: 0 });
    shop.later(1);
    expect(await read(shop)).toEqual({ read: 0, stored: 0, found: 0, unmatched: 0 });

    const [payment] = await shop.sql`
      SELECT type, reporting_category, subject, currency, amount, fee, net, cents, card_fee_cents
      FROM stripe_balance_transactions WHERE source_id = ${order.chargeId}
    `;
    expect(payment).toEqual({
      ...{ type: 'charge', reporting_category: 'charge', subject: 'payment', currency: 'usd' },
      ...{ amount: '2999', fee: '174', net: '2825', cents: '2999', card_fee_cents: '174' },
    });
  });

  it('goes over all of it again after a reading that stopped half-way', async () => {
    shop.later(1);
    for (let i = 0; i < 150; i += 1) shop.standIn.accountFee(3);
    const [before] = await shop.sql`SELECT * FROM stripe_balance_reads`;
    const had = (await stored(shop)).length;
    const newest = [...shop.standIn.transactions.keys()].at(-1);
    // The second page does not come.
    const client = stripeClient(shop.standIn.settings);
    const broken = readStripeBalance(
      {
        ...shop.deps,
        stripe: {
          ...client,
          async *balanceTransactions(since) {
            for await (const page of client.balanceTransactions(since)) {
              yield page;
              shop.standIn.fail(500, /balance_transactions/, { times: 5, retry: false });
            }
          },
        },
      },
      shop.context,
    );
    await expect(broken).rejects.toThrow(StripeApiError);
    shop.standIn.recover();
    // What is there is the newest, and nothing says that it is all.
    expect(await stored(shop)).toHaveLength(had + 100);
    expect(await stored(shop)).toContain(newest);
    expect(await shop.sql`SELECT * FROM stripe_balance_reads`).toEqual([before]);

    shop.later(3);
    expect(await read(shop)).toMatchObject({ stored: 50 });
    expect(await stored(shop)).toEqual([...shop.standIn.transactions.keys()].sort());
  });

  it('ends once the worker has to stop, and does not count as a reading', async () => {
    const [before] = await shop.sql`SELECT * FROM stripe_balance_reads`;
    shop.later(1);
    shop.standIn.accountFee(3);
    const stopping = { ...shop.context, signal: AbortSignal.abort() };
    await expect(readStripeBalance(depsOf(shop), stopping)).rejects.toThrow(/abort/i);
    expect(await shop.sql`SELECT * FROM stripe_balance_reads`).toEqual([before]);
  });

  it('never moves its mark back, and changes nothing that is stored', async () => {
    const [mark] = await shop.sql<{ to: Date }[]>`SELECT read_to AS to FROM stripe_balance_reads`;
    const early = new Date(Number(mark?.to) - 5 * DAY);
    await readStripeBalance({ ...depsOf(shop), clock: () => early }, shop.context);
    expect(await shop.sql`SELECT read_to AS to FROM stripe_balance_reads`).toEqual([mark]);
    for (const change of [
      shop.app`UPDATE stripe_balance_transactions SET amount = 1`,
      shop.app`DELETE FROM stripe_balance_transactions`,
      shop.app`DELETE FROM stripe_balance_reads`,
    ]) {
      await expect(change).rejects.toThrow(/permission denied/);
    }
  });

  it('puts an account in another currency into dollars, and reads on where that cannot be done', async () => {
    shop.standIn.settlement = { currency: 'sek', rate: 10 };
    const order = await sale(shop);
    const refund = shop.standIn.refund(order.chargeId);
    shop.standIn.payout(1000);
    // Stripe leaves the rate out of one of them.
    for (const one of shop.standIn.transactions.values()) {
      if (one.source === refund.id || one.type === 'payout') one.exchange_rate = null;
    }
    await read(shop);
    shop.standIn.settlement = null;
    const rows = await shop.sql`
      SELECT subject, amount, cents, card_fee_cents FROM stripe_balance_transactions
      WHERE currency = 'sek' ORDER BY id
    `;
    expect([...rows]).toEqual([
      { subject: 'payment', amount: '29990', cents: '2999', card_fee_cents: '174' },
      { subject: 'refund', amount: '-29990', cents: null, card_fee_cents: null },
      { subject: 'account', amount: '-10000', cents: null, card_fee_cents: null },
    ]);
  });
});

describe('a payment that Stripe never told us of (plan 5.7, 6.4)', () => {
  const shop = useShop();

  it('gives a second payment back by itself, though the page had ended', async () => {
    const order = await shop.order();
    // They went back and forth: the first page is not the one of the order any more.
    const standing = shop.standIn.pay(await shop.page(order, 2));
    await shop.hearAll();
    const second = shop.standIn.pay(order.checkoutId);
    // Stripe's word of it gets lost, and nobody else looks at that page.
    expect(shop.news().map(({ type }) => type)).toContain('checkout.session.completed');
    shop.later(0, 1);
    await sweepPayments(shop.deps, shop.context);
    expect(await shop.sql`SELECT FROM second_payments`).toHaveLength(0);

    expect(await read(shop)).toMatchObject({ found: 1, unmatched: 0 });
    expect(await shop.sql`SELECT charge_id, order_id FROM second_payments`).toEqual([
      { charge_id: second.id, order_id: order.orderId },
    ]);
    expect(await shop.refunds(order.orderId)).toMatchObject([
      { reason: 'paid_twice', amount: '2999', second_payment_id: second.payment_intent },
    ]);
    const refunded = (id: string) => shop.standIn.charges.get(id)?.refunded;
    expect([refunded(second.id), refunded(standing.id)]).toEqual([true, false]);
    expect(await shop.row(order.orderId)).toMatchObject({
      ...{ status: 'paid', stripe_charge_id: standing.id },
    });

    // Nothing of it is left to anybody, and it is not found again.
    await shop.hearAll();
    for (const days of [0, 2, 1]) {
      shop.later(days, 1);
      expect(await read(shop)).toMatchObject({ found: 0, unmatched: 0 });
    }
    expect(await shop.queueItems()).toEqual([]);
    // Neither the log says who it was.
    const [line] = shop.logged.filter((one) => one.includes('had not told us of'));
    expect(line).toContain(second.id);
    expect(line).not.toContain('@');
  });

  it('gives the buyer the game, and the streamer the sale, when it was the only payment', async () => {
    const { code } = await seedStreamer(shop.sql, 'unheard');
    const order = await shop.order({ code });
    shop.standIn.pay(order.checkoutId);
    shop.news();
    expect(await read(shop)).toMatchObject({ found: 1, unmatched: 0 });
    expect(await shop.row(order.orderId)).toMatchObject({
      status: 'paid',
      attribution: 'credited',
    });
    expect(await shop.licences(order.orderId)).toMatchObject([{ status: 'active' }]);
    expect((await shop.ledger(order.orderId)).map(([, line]) => line)).toContain('commission');
    expect((await shop.mails(order.orderId)).map((mail) => mail.template_id)).toEqual(['receipt']);
  });

  it('asks again when Stripe gives no answer, and brings it to nobody before', async () => {
    const lost = await shop.order();
    shop.standIn.pay(lost.checkoutId);
    const stray = shop.standIn.pay(await byHand(shop));
    shop.news();
    shop.later(1, 1);
    const [about] = [...shop.standIn.charges.values()].filter(
      ({ metadata }) => metadata.order_id === lost.orderId,
    );
    shop.standIn.fail(503, new RegExp(`charges/${about?.id}`), { times: 5, retry: false });
    await expect(read(shop)).rejects.toThrow('Stripe gave no answer about 1 payments');
    shop.standIn.recover();
    // The other one is with the founders already: it is none of ours.
    const items = async () => (await found(shop)).map(({ subject }) => subject);
    const number = [...shop.standIn.transactions.values()].find((one) => one.source === stray.id);
    expect(await items()).toEqual([`stripe:${number?.id}`]);
    expect(await shop.row(lost.orderId)).toMatchObject({ status: 'created' });

    // The job tries again some minutes later.
    expect(await read(shop)).toMatchObject({ found: 1, unmatched: 0 });
    expect(await shop.row(lost.orderId)).toMatchObject({ status: 'paid' });
    expect(await items()).toHaveLength(1);
  });

  it('leaves one that cannot be to a founder, and looks at the others', async () => {
    const [wrong, right] = [await shop.order(), await shop.order()];
    shop.standIn.pay(wrong.checkoutId);
    // Nothing of ours is sold for anything but dollars, so what Stripe says of it cannot be.
    const session = shop.standIn.sessions.get(wrong.checkoutId);
    if (session) session.currency = 'eur';
    shop.standIn.pay(right.checkoutId);
    shop.news();
    shop.later(1, 1);
    const known = (await found(shop)).length;
    expect(await read(shop)).toMatchObject({ found: 1, unmatched: 1 });
    expect(await shop.row(right.orderId)).toMatchObject({ status: 'paid' });
    expect(await shop.row(wrong.orderId)).toMatchObject({ status: 'created' });
    expect((await found(shop)).slice(known)).toMatchObject([
      { evidence: { summary: 'A payment at Stripe belongs to no order.' } },
    ]);
    // It has been seen, so nobody asks Stripe about it every day.
    expect(await read(shop)).toMatchObject({ found: 0, unmatched: 0 });
  });
});

describe('what only one side has (plan 5.7)', () => {
  const shop = useShop();

  /** Reads two days later, and nothing new is in the queue after it. */
  const allIsWell = async () => {
    await shop.hearAll();
    shop.later(2);
    // A second payment is there already, as something to be paid back.
    const before = await found(shop);
    expect(await read(shop)).toMatchObject({ unmatched: 0 });
    expect(await found(shop)).toEqual(before);
  };

  it('finds nothing where all is well: sales, refunds, a second payment, our own fees', async () => {
    const [refunded, back, waiting] = [await sale(shop), await sale(shop), await sale(shop)];
    shop.standIn.refund(refunded.chargeId);
    shop.standIn.failRefund(shop.standIn.refund(back.chargeId).id);
    // This one is still on its way: no money has moved.
    shop.standIn.refundsPend = true;
    shop.standIn.refund(waiting.chargeId);
    shop.standIn.refundsPend = false;
    const twice = await shop.order();
    shop.standIn.pay(twice.checkoutId);
    shop.standIn.pay(await shop.page(twice, 2));
    shop.standIn.accountFee(12);
    shop.standIn.payout(5000);
    await allIsWell();
  });

  it('nor with a dispute that was won or lost, or a bank that only asks', async () => {
    const [won, lost, asked] = [await sale(shop), await sale(shop), await sale(shop)];
    shop.standIn.winDispute(shop.standIn.dispute(won.chargeId).id);
    shop.standIn.loseDispute(shop.standIn.dispute(lost.chargeId).id);
    shop.standIn.dispute(asked.chargeId, { inquiry: true });
    await allIsWell();
  });

  it('brings a payment, a refund and a dispute that we never heard of to the founders, once', async () => {
    const [plain, refunded, disputed] = [await sale(shop), await sale(shop), await sale(shop)];
    // Somebody took money in Stripe's dashboard; and two events never came.
    const stray = shop.standIn.pay(await byHand(shop));
    const refund = shop.standIn.refund(refunded.chargeId);
    const dispute = shop.standIn.dispute(disputed.chargeId);
    shop.news();

    // Either side may be a little late.
    expect(await read(shop)).toMatchObject({ unmatched: 0 });
    shop.later(1, 1);
    expect(await read(shop)).toMatchObject({ unmatched: 3 });
    const number = (source: string) =>
      [...shop.standIn.transactions.values()].find((one) => one.source === source)?.id;
    const all = (await found(shop)).filter(({ subject }) => subject.startsWith('stripe:txn_'));
    expect(all).toHaveLength(3);
    const items = [stray.id, refund.id, dispute.id].map((id) =>
      all.find(({ subject }) => subject === `stripe:${number(id)}`),
    );
    expect(items.map((item) => item?.evidence.summary)).toEqual([
      'A payment at Stripe belongs to no order.',
      'A refund at Stripe is not in our books.',
      'A dispute at Stripe is not in our books.',
    ]);
    expect(items[1]?.evidence).toEqual({
      side: 'stripe',
      summary: 'A refund at Stripe is not in our books.',
      facts: [
        { label: 'Stripe’s number', value: { code: number(refund.id) } },
        { label: 'Stripe calls it', value: { text: 'refund' } },
        { label: 'It belongs to', value: { code: refund.id } },
        { label: 'Amount', value: { cents: -2999 } },
        { label: 'When', value: { at: new Date(refund.created * 1000).toISOString() } },
      ],
    });
    expect(JSON.stringify(items)).not.toContain(plain.chargeId);
    expect(JSON.stringify(items)).not.toContain('@');
    shop.later(1);
    expect(await read(shop)).toMatchObject({ unmatched: 0 });
  });

  it('says of one that is open whether it has its other side by now', async () => {
    const order = await sale(shop);
    const refund = shop.standIn.refund(order.chargeId);
    const event = shop.news().find(({ type }) => type === 'charge.refunded');
    shop.later(1, 1);
    expect(await read(shop)).toMatchObject({ unmatched: 1 });
    const movement = [...shop.standIn.transactions.values()].find(
      (one) => one.source === refund.id,
    );
    const subject = `stripe:${String(movement?.id)}`;
    expect(await byNow(shop, subject)).toEqual([]);
    if (!event) throw new Error('no event');
    await shop.hear(event);
    expect(await byNow(shop, subject)).toEqual([LATE]);
  });

  it('brings what we have and Stripe has not, and leaves what was paid back some other way', async () => {
    const orders = [await sale(shop), await sale(shop), await sale(shop), await sale(shop)];
    const [paid, refunded, disputed, byHand] = orders.map(({ orderId }) => orderId);
    const [, second, third, fourth] = orders;
    if (!second || !third || !fourth) throw new Error('four orders');
    shop.standIn.refund(second.chargeId);
    shop.standIn.dispute(third.chargeId);
    shop.standIn.refund(fourth.chargeId);
    const twice = await shop.order();
    shop.standIn.pay(twice.checkoutId);
    shop.standIn.pay(await shop.page(twice, 2));
    await shop.hearAll();
    // As after a restore of the wrong database, or with the key of another account.
    const strangers = [paid, refunded, disputed, twice.orderId].map(String);
    const [elsewhere] = await shop.sql`
      WITH was AS (SELECT id, stripe_refund_id AS stripe FROM refunds WHERE order_id = ${String(byHand)})
      UPDATE refunds SET stripe_refund_id = NULL FROM was WHERE refunds.id = was.id RETURNING was.stripe
    `;
    const [charges, refunds, disputes, seconds] = await Promise.all([
      shop.sql`SELECT stripe_charge_id AS id FROM orders WHERE id = ${strangers[0] ?? ''}`,
      shop.sql`SELECT id, stripe_refund_id AS stripe FROM refunds WHERE order_id = ${strangers[1] ?? ''}`,
      shop.sql`SELECT id, stripe_dispute_id AS stripe FROM disputes WHERE order_id = ${strangers[2] ?? ''}`,
      shop.sql`SELECT charge_id AS id FROM second_payments WHERE order_id = ${strangers[3] ?? ''}`,
    ]);
    const gone = new Set(
      [
        charges[0]?.id,
        refunds[0]?.stripe,
        disputes[0]?.stripe,
        seconds[0]?.id,
        elsewhere?.stripe,
      ].map(String),
    );
    const all = new Map(shop.standIn.transactions);
    for (const [id, { source }] of all) {
      if (gone.has(String(source))) shop.standIn.transactions.delete(id);
    }

    const known = (await found(shop)).length;
    expect(await read(shop)).toMatchObject({ unmatched: 0 });
    shop.later(1, 1);
    expect(await read(shop)).toMatchObject({ unmatched: 4 });
    const items = (await found(shop)).slice(known);
    expect(items.map(({ subject }) => subject).sort()).toEqual(
      [
        `order:${strangers[0]}`,
        `refund:${String(refunds[0]?.id)}`,
        `dispute:${String(disputes[0]?.id)}`,
        `stripe:${String(seconds[0]?.id)}`,
      ].sort(),
    );
    expect(items.every(({ evidence }) => evidence.side === 'platform')).toBe(true);
    const refund = items.find(({ subject }) => subject.startsWith('refund:'));
    expect(refund?.evidence).toMatchObject({
      summary: 'A refund is not on our balance at Stripe.',
      facts: [
        { label: 'Order', value: { code: strangers[1] } },
        { label: 'Stripe’s number', value: { code: String(refunds[0]?.stripe) } },
        { label: 'Amount', value: { cents: -2999 } },
        { label: 'When' },
      ],
    });
    for (const { subject } of items) expect(await byNow(shop, subject)).toEqual([]);

    // They come once, and each says so when Stripe has listed it after all.
    expect(await read(shop)).toMatchObject({ unmatched: 0 });
    for (const [id, movement] of all) shop.standIn.transactions.set(id, movement);
    await read(shop);
    for (const { subject } of items) expect(await byNow(shop, subject)).toEqual([LATE]);
  });

  it('asks a founder about a movement that Stripe does not explain, and not a second time', async () => {
    const strange = shop.standIn.accountFee(700, 'Correction');
    strange.type = 'adjustment';
    strange.reporting_category = 'other_adjustment';
    strange.source = (await sale(shop)).chargeId;
    shop.later(1, 1);
    expect(await read(shop)).toMatchObject({ unmatched: 1 });
    const [item] = await shop.sql<{ id: string; evidence: unknown }[]>`
      SELECT id, evidence FROM founder_queue_items WHERE subject = ${`stripe:${strange.id}`}
    `;
    if (!item) throw new Error('no item');
    // That we know the payment explains nothing.
    expect(await byNow(shop, `stripe:${strange.id}`)).toEqual([]);
    // What Stripe wrote about it stays at Stripe: it can quote a customer.
    expect(JSON.stringify(item.evidence)).not.toContain('Correction');
    expect(item.evidence).toMatchObject({
      summary: 'Stripe moved money, and nothing says what for.',
    });
    const [founder] = await shop.sql<{ id: string }[]>`
      WITH person AS (
        INSERT INTO users (email, email_normalized) VALUES ('ada@x.test', 'ada@x.test') RETURNING id
      )
      INSERT INTO founders (user_id) SELECT id FROM person RETURNING user_id AS id
    `;
    await decideQueueItem(shop.app, item.id, {
      ...{ founderId: founder?.id ?? '', decision: 'explain', now: shop.now },
      reason: 'Stripe put a fee right.',
    });
    shop.later(1);
    expect(await read(shop)).toMatchObject({ unmatched: 0 });
  });

  it('brings no more than fifty of a kind in a day', async () => {
    for (let i = 0; i < 60; i += 1) {
      const strange = shop.standIn.accountFee(1);
      strange.type = 'transfer';
    }
    shop.later(1, 1);
    expect(await read(shop)).toMatchObject({ unmatched: 50 });
    shop.later(1);
    expect(await read(shop)).toMatchObject({ unmatched: 10 });
  });
});
