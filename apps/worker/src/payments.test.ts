import {
  expireAbandonedOrders,
  storeStripeEvent,
  syncPayment,
  unpaidPages,
  type PaymentSource,
} from '@sp/db';
import { StripeApiError, stripeClient } from '@sp/integrations/stripe';
import { describe, expect, it } from 'vitest';

import { handleStripeEvent, sweepPayments, type PaymentJobDeps } from './payments';
import { useShop, type ShopOrder } from './test-shop';

/** The order as it stands, in the few words the tests are about. */
interface Standing {
  status: string;
  licences: string[];
  mails: string[];
}

describe('a payment becomes a game (plan 6.1 steps 6 and 7, 6.4, 6.5)', () => {
  const shop = useShop();
  const standing = async (order: ShopOrder): Promise<Standing> => ({
    status: String((await shop.row(order.orderId)).status),
    licences: (await shop.licences(order.orderId)).map(({ status }) => status),
    mails: (await shop.mails(order.orderId)).map(({ template_id }) => template_id),
  });
  const PAID: Standing = { status: 'paid', licences: ['active'], mails: ['receipt'] };

  it('keeps what Stripe charged, gives the game at once and queues one receipt', async () => {
    const order = await shop.order({ taxCents: 243n });
    const charge = shop.standIn.pay(order.checkoutId, {
      taxCents: 243,
      card: { fingerprint: 'fpOfThisCard' },
      riskLevel: 'normal',
    });
    expect(await shop.hearAll()).toEqual([
      {
        result: 'synced',
        orderId: order.orderId,
        changes: ['paid'],
        leftOpen: [],
        refundWaits: null,
        attributed: 'no_code',
        sale: 'posted',
        moved: null,
        held: null,
        settled: true,
      },
    ]);
    expect(await shop.row(order.orderId)).toMatchObject({
      status: 'paid',
      total_cents: '3242',
      tax_cents: '243',
      tax_country: 'US',
      tax_state: 'WA',
      stripe_checkout_session_id: order.checkoutId,
      stripe_payment_intent_id: charge.payment_intent,
      stripe_charge_id: charge.id,
      card_fingerprint: 'fpOfThisCard',
      radar_risk_level: 'normal',
      paid_at: new Date(charge.created * 1000),
      duplicate_of: null,
    });
    expect(await shop.licences(order.orderId)).toEqual([
      { user_id: order.buyerUserId, game_id: order.gameId, kind: 'purchase', status: 'active' },
    ]);
    expect(await shop.mails(order.orderId)).toEqual([
      {
        template_id: 'receipt',
        recipient: order.email,
        idempotency_key: `receipt:${order.orderId}`,
      },
    ]);
    expect(shop.queued).toEqual([
      { name: 'message-send', payload: { messageId: expect.any(String) } },
    ]);
  });

  it('is paid when the money is there, not when the buyer is done with the page', async () => {
    const [arrives, never] = [await shop.order(), await shop.order()];
    shop.standIn.payLater(arrives.checkoutId);
    shop.standIn.payLater(never.checkoutId);
    for (const outcome of await shop.hearAll()) expect(outcome).toMatchObject({ changes: [] });
    for (const order of [arrives, never]) {
      expect(await standing(order)).toEqual({ status: 'created', licences: [], mails: [] });
    }

    shop.later(3);
    shop.standIn.settlePayment(arrives.checkoutId, 'succeeded');
    shop.standIn.settlePayment(never.checkoutId, 'failed');
    expect((await shop.hearAll()).map((one) => one && 'changes' in one && one.changes)).toEqual([
      ['paid'],
      ['failed'],
    ]);
    expect(await standing(arrives)).toEqual(PAID);
    expect(await standing(never)).toEqual({ status: 'failed', licences: [], mails: [] });
  });

  it('ends an order that nobody paid for, and a card that was refused ends nothing', async () => {
    const order = await shop.order();
    shop.standIn.decline(order.checkoutId);
    expect(await shop.hearAll()).toEqual([]);
    expect(await syncPayment(shop.deps, { checkoutId: order.checkoutId }, 'request')).toMatchObject(
      { changes: [] },
    );
    expect((await standing(order)).status).toBe('created');

    shop.standIn.expire(order.checkoutId);
    expect(await shop.hearAll()).toMatchObject([{ changes: ['expired'] }]);
    expect(await standing(order)).toEqual({ status: 'expired', licences: [], mails: [] });
  });

  it('ends the same whatever order the events come in, and however often', async () => {
    const order = await shop.order();
    shop.standIn.payLater(order.checkoutId);
    shop.standIn.settlePayment(order.checkoutId, 'succeeded');
    const [completed, succeeded] = shop.news();
    if (!completed || !succeeded) throw new Error('two events');
    expect(await shop.hear(succeeded)).toMatchObject({ changes: ['paid'] });
    // Handled before: nothing is asked. As a new event with the old news: nothing is changed.
    const asked = shop.standIn.calls.length;
    expect(await shop.hear(succeeded)).toBeNull();
    expect(shop.standIn.calls).toHaveLength(asked);
    expect(await shop.hear(completed)).toMatchObject({ result: 'synced', changes: [] });
    expect(await shop.hear({ ...succeeded, id: 'evt_again' })).toMatchObject({ changes: [] });
    expect(await standing(order)).toEqual(PAID);
  });

  it('gives one game and one receipt when several jobs look at one payment at once', async () => {
    const order = await shop.order();
    shop.standIn.pay(order.checkoutId);
    const [event] = shop.news();
    if (!event) throw new Error('no event');
    const outcomes = await Promise.all(
      ['a', 'b', 'c', 'd'].map((name) => shop.hear({ ...event, id: `evt_at_once_${name}` })),
    );
    expect(outcomes.flatMap((one) => (one?.result === 'synced' ? one.changes : []))).toEqual([
      'paid',
    ]);
    expect(await standing(order)).toEqual(PAID);
    expect(Number((await shop.row(order.orderId)).sync_seq)).toBe(4);
  });

  it('asks Stripe again when something was applied while it was being asked', async () => {
    const order = await shop.order();
    shop.standIn.expire(order.checkoutId);
    shop.news();
    const { deps } = shop;
    const asked: string[] = [];
    /** Another job applies the same news between our question and our answer. */
    const stripe: PaymentSource = {
      ...deps.stripe,
      payment: async (ref) => {
        const facts = await deps.stripe.payment(ref);
        if (asked.push('asked') === 1) await syncPayment(deps, ref, 'other');
        return facts;
      },
    };
    const outcome = await syncPayment(
      { ...deps, stripe },
      { checkoutId: order.checkoutId },
      'request',
    );
    expect(outcome).toMatchObject({ result: 'synced', changes: [] });
    expect(asked).toHaveLength(2);
    expect((await standing(order)).status).toBe('expired');
  });

  it('gives up for now when the order never holds still, and changes nothing', async () => {
    const order = await shop.order();
    const { deps } = shop;
    const stripe: PaymentSource = {
      ...deps.stripe,
      payment: async (ref) => {
        const facts = await deps.stripe.payment(ref);
        await shop.sql`UPDATE orders SET sync_seq = sync_seq + 1 WHERE id = ${order.orderId}`;
        return facts;
      },
    };
    await expect(
      syncPayment({ ...deps, stripe }, { checkoutId: order.checkoutId }, 'request'),
    ).rejects.toThrow('kept changing');
    expect((await standing(order)).status).toBe('created');
  });

  it('leaves an event for later when Stripe does not answer, and the order as it was', async () => {
    const order = await shop.order();
    shop.standIn.pay(order.checkoutId);
    const [event] = shop.news();
    if (!event) throw new Error('no event');
    shop.standIn.fail(500, /checkout/, { retry: false });
    await expect(shop.hear(event)).rejects.toThrow(StripeApiError);
    expect(await standing(order)).toEqual({ status: 'created', licences: [], mails: [] });
    const handled = () => shop.sql`
      SELECT processed_at FROM stripe_events WHERE event_id = ${event.id}
    `;
    expect(await handled()).toEqual([{ processed_at: null }]);

    // One answer that is lost on its way is asked for again by itself.
    shop.standIn.loseAnswer(/checkout/);
    expect(await shop.hear(event)).toMatchObject({ changes: ['paid'] });
    expect(await handled()).toEqual([{ processed_at: shop.now }]);
  });

  it('believes nothing that does not fit: another currency, or paid without a charge', async () => {
    const order = await shop.order();
    shop.standIn.pay(order.checkoutId);
    const { deps } = shop;
    const saying = (
      change: (facts: NonNullable<Awaited<ReturnType<PaymentSource['payment']>>>) => void,
    ) => {
      const stripe: PaymentSource = {
        ...deps.stripe,
        payment: async (ref) => {
          const facts = await deps.stripe.payment(ref);
          if (facts) change(facts);
          return facts;
        },
      };
      return syncPayment({ ...deps, stripe }, { checkoutId: order.checkoutId }, 'request');
    };
    await expect(saying((facts) => (facts.checkout.currency = 'eur'))).rejects.toThrow('currency');
    await expect(saying((facts) => (facts.checkout.taxCents = null))).rejects.toThrow('what with');
    await expect(saying((facts) => (facts.charge = null))).rejects.toThrow('what with');
    expect(await standing(order)).toEqual({ status: 'created', licences: [], mails: [] });
    await shop.hearAll();
    expect(await standing(order)).toEqual(PAID);
  });

  it('sends the money back to who deleted their account while paying, and tells them if it can', async () => {
    const [deleted, emptied] = [await shop.order(), await shop.order()];
    await shop.sql`UPDATE users SET deleted_at = now() WHERE id = ${deleted.buyerUserId}`;
    await shop.sql`
      UPDATE users SET deleted_at = now(), email = NULL, email_normalized = NULL
      WHERE id = ${emptied.buyerUserId}
    `;
    for (const { checkoutId } of [deleted, emptied]) shop.standIn.pay(checkoutId);
    await shop.hearAll();
    // And what Stripe says of the refunds (the rest is in deleted-accounts.test.ts).
    await shop.hearAll();
    const back = { status: 'refunded', licences: ['revoked'] };
    expect(await standing(deleted)).toEqual({ ...back, mails: ['refund'] });
    expect(await standing(emptied)).toEqual({ ...back, mails: [] });
  });

  it('knows its own payments: a page made by hand, whoever it names, changes no order', async () => {
    const order = await shop.order();
    const byHand = await stripeClient(shop.standIn.settings).createCheckout({
      orderId: order.orderId,
      attempt: 9,
      productName: 'By hand',
      priceCents: 100n,
      taxBehavior: 'exclusive',
      email: 'someone@buyer.test',
      expiresAt: new Date(shop.now.getTime() + 31 * 60_000),
      successUrl: 'https://store.example/thanks',
      cancelUrl: 'https://store.example/',
    });
    const session = shop.standIn.sessions.get(byHand.id);
    // As from a payment link: it can name our order, and holds none of our metadata.
    if (session) session.metadata = {};
    shop.standIn.pay(byHand.id);
    expect(await shop.hearAll()).toEqual([{ result: 'not_ours' }]);
    if (session) session.metadata = { order_id: '018f0000-0000-7000-8000-000000000000' };
    expect(await syncPayment(shop.deps, { checkoutId: byHand.id }, 'request')).toEqual({
      result: 'unknown_order',
      orderId: '018f0000-0000-7000-8000-000000000000',
    });
    expect((await standing(order)).status).toBe('created');
  });

  it('writes nothing about the buyer or the card into the logs', async () => {
    shop.logged.length = 0;
    const order = await shop.order({ buyer: { email: 'robin.private@buyer.test' } });
    shop.standIn.pay(order.checkoutId, {
      name: 'Robin Private',
      country: 'NO',
      card: { fingerprint: 'fpPrivate' },
    });
    await shop.hearAll();
    const logs = shop.logged.join('\n');
    expect(logs).toContain(order.orderId);
    for (const secret of ['robin', 'private', '"NO"', 'fpPrivate']) {
      expect(logs.toLowerCase()).not.toContain(secret.toLowerCase());
    }
  });
});

describe('a second payment for the same game (plan 6.4, Refund Policy 13.1)', () => {
  const shop = useShop();
  /** Two orders of one buyer for one game, each with an open payment page: the first was given up. */
  const two = async () => {
    const first = await shop.order();
    await shop.sql`UPDATE orders SET status = 'expired' WHERE id = ${first.orderId}`;
    const second = await shop.order({ buyer: { userId: first.buyerUserId } });
    return [first, second] as const;
  };
  const refundsAsked = () => shop.standIn.calls.filter(({ call }) => call === 'POST /v1/refunds');

  it('AT-12 is no sale, gives no licence, and goes back in full by itself, once', async () => {
    const [first, second] = await two();
    shop.standIn.pay(second.checkoutId);
    const charge = shop.standIn.pay(first.checkoutId, { taxCents: 100 });
    const [paid, again] = shop.news();
    if (!paid || !again) throw new Error('two events');
    expect(await shop.hear(paid)).toMatchObject({ orderId: second.orderId, changes: ['paid'] });
    expect(await shop.hear(again)).toMatchObject({
      orderId: first.orderId,
      changes: ['paid_twice'],
      refundWaits: null,
    });
    expect(refundsAsked()).toMatchObject([
      { params: { payment_intent: charge.payment_intent, reason: 'duplicate' } },
    ]);
    // The same event again, and those of the refund itself, find everything done.
    expect(await shop.hear({ ...again, id: 'evt_twice_again' })).toMatchObject({ changes: [] });
    for (const outcome of await shop.hearAll()) expect(outcome).toMatchObject({ changes: [] });
    expect(refundsAsked()).toHaveLength(1);

    expect(await shop.row(first.orderId)).toMatchObject({
      status: 'expired',
      duplicate_of: second.orderId,
      paid_at: null,
      attribution: null,
      total_cents: '3099',
      tax_cents: '100',
      stripe_payment_intent_id: charge.payment_intent,
      stripe_charge_id: charge.id,
    });
    expect(await shop.refunds(first.orderId)).toMatchObject([
      {
        path: 'automatic',
        reason: 'paid_twice',
        status: 'succeeded',
        amount: '3099',
        tax: '100',
        second_payment_id: charge.payment_intent,
      },
    ]);
    expect(await shop.licences(first.orderId)).toEqual([]);
    // No receipt, but word of the refund.
    expect(await shop.mails(first.orderId)).toMatchObject([{ template_id: 'refund' }]);
    expect(await shop.licences(second.orderId)).toMatchObject([{ status: 'active' }]);
    expect(await shop.refunds(second.orderId)).toEqual([]);
    // No founder has anything to do.
    expect(await shop.queueItems()).toEqual([]);
  });

  it('is known whichever of the two is looked at first, and when both are at once', async () => {
    for (const how of ['first', 'at once'] as const) {
      const [first, second] = await two();
      shop.standIn.pay(first.checkoutId);
      shop.standIn.pay(second.checkoutId);
      const outcomes =
        how === 'at once'
          ? await Promise.all(shop.news().map((event) => shop.hear(event)))
          : await shop.hearAll();
      expect(
        outcomes.flatMap((one) => (one?.result === 'synced' ? one.changes : [])).sort(),
      ).toEqual(['paid', 'paid_twice']);
      const rows = [await shop.row(first.orderId), await shop.row(second.orderId)];
      const [stands] = rows.filter(({ status }) => status === 'paid');
      const [other] = rows.filter(({ status }) => status !== 'paid');
      expect(other).toMatchObject({ status: 'expired', duplicate_of: stands?.id });
      await shop.hearAll();
      expect(await shop.refunds(String(other?.id))).toMatchObject([{ status: 'succeeded' }]);
      expect(await shop.refunds(String(stands?.id))).toEqual([]);
      expect([
        ...(await shop.licences(first.orderId)),
        ...(await shop.licences(second.orderId)),
      ]).toHaveLength(1);
    }
  });

  it('is kept from happening: the page of another open order is closed once one is paid', async () => {
    const [first, second] = await two();
    shop.standIn.pay(first.checkoutId);
    expect(await shop.hearAll()).toMatchObject([
      { result: 'synced', orderId: first.orderId, changes: ['paid'], leftOpen: [] },
    ]);
    expect((await shop.row(second.orderId)).status).toBe('expired');
    expect(shop.standIn.sessions.get(second.checkoutId)?.status).toBe('expired');
    // Its own event, which closing the page made, finds everything done.
    expect(await shop.hearAll()).toMatchObject([{ orderId: second.orderId, changes: [] }]);
  });

  it('gives the game also when that page cannot be closed, and says so', async () => {
    const [first, second] = await two();
    shop.standIn.pay(first.checkoutId);
    shop.standIn.fail(500, /expire/, { retry: false });
    expect(await shop.hearAll()).toMatchObject([
      { changes: ['paid'], leftOpen: [second.checkoutId] },
    ]);
    expect((await shop.row(first.orderId)).status).toBe('paid');
    expect(shop.logged.at(-1)).toContain('"leftOpen":1');
  });

  it('is also one on another page of the same order, which keeps its first payment', async () => {
    const order = await shop.order();
    const later = await shop.page(order, 2);
    const paid = shop.standIn.pay(later);
    const again = shop.standIn.pay(order.checkoutId, { taxCents: 77 });
    expect(await shop.hearAll()).toMatchObject([
      { changes: ['paid'] },
      { changes: ['paid_twice'] },
    ]);
    expect(await shop.row(order.orderId)).toMatchObject({
      status: 'paid',
      duplicate_of: null,
      total_cents: '2999',
      stripe_payment_intent_id: paid.payment_intent,
      stripe_checkout_session_id: later,
    });
    await shop.hearAll();
    expect(await shop.refunds(order.orderId)).toMatchObject([
      { status: 'succeeded', amount: '3076', second_payment_id: again.payment_intent },
    ]);
    expect(await shop.licences(order.orderId)).toMatchObject([{ status: 'active' }]);
  });

  it('waits for an order that is being opened at that moment, and stands before it', async () => {
    const first = await shop.order();
    await shop.sql`UPDATE orders SET status = 'expired' WHERE id = ${first.orderId}`;
    shop.standIn.pay(first.checkoutId);
    const [event] = shop.news();
    if (!event) throw new Error('no event');
    // The buyer comes back and starts over. Until that is committed, the job cannot see it.
    let heard: ReturnType<typeof shop.hear> | undefined;
    const second = await shop.sql.begin(async (tx) => {
      const [opened] = await tx<{ id: string }[]>`
        INSERT INTO orders (buyer_user_id, game_id, status, list_price_cents, discount_cents,
          price_cents, snapshot)
        SELECT buyer_user_id, game_id, 'created', list_price_cents, discount_cents, price_cents,
          snapshot
        FROM orders WHERE id = ${first.orderId}
        RETURNING id
      `;
      heard = shop.hear(event);
      await shop.someoneWaits();
      return opened?.id ?? '';
    });
    expect(await heard).toMatchObject({ orderId: first.orderId, changes: ['paid'] });
    expect((await shop.row(first.orderId)).status).toBe('paid');
    expect((await shop.row(second)).status).toBe('expired');
    expect(await shop.licences(first.orderId)).toMatchObject([{ status: 'active' }]);
  });

  it('names the order that stands also when it is the third', async () => {
    const [first, second] = await two();
    const third = await shop.page(first, 2);
    shop.standIn.pay(second.checkoutId);
    const paid = shop.standIn.pay(first.checkoutId);
    shop.standIn.pay(third);
    await shop.hearAll();
    // Each of its payments goes back, and it keeps the IDs of the first.
    expect(await shop.row(first.orderId)).toMatchObject({
      duplicate_of: second.orderId,
      stripe_payment_intent_id: paid.payment_intent,
    });
    await shop.hearAll();
    const refunds = await shop.refunds(first.orderId);
    expect(refunds).toMatchObject([{ status: 'succeeded' }, { status: 'succeeded' }]);
    expect(new Set(refunds.map((refund) => refund.second_payment_id)).size).toBe(2);
  });

  it('counts only while the first stands: a game that was given back can be bought again', async () => {
    const first = await shop.order();
    shop.standIn.refund(shop.standIn.pay(first.checkoutId).id);
    await shop.hearAll();
    const second = await shop.order({ buyer: { userId: first.buyerUserId } });
    shop.standIn.pay(second.checkoutId);
    expect(await shop.hearAll()).toMatchObject([{ orderId: second.orderId, changes: ['paid'] }]);
  });

  it('does not end an order whose buyer moved on to a newer page', async () => {
    const order = await shop.order();
    const later = await shop.page(order, 2);
    shop.standIn.expire(order.checkoutId);
    expect(await shop.hearAll()).toMatchObject([{ changes: [] }]);
    expect((await shop.row(order.orderId)).status).toBe('created');
    shop.standIn.expire(later);
    expect(await shop.hearAll()).toMatchObject([{ changes: ['expired'] }]);
  });
});

describe('payments that no webhook told us about', () => {
  const shop = useShop();
  const sweep = (deps: PaymentJobDeps = shop.deps) => sweepPayments(deps, shop.context);
  const status = async ({ orderId }: ShopOrder) => String((await shop.row(orderId)).status);

  it('are found within minutes: the paid ones, those that ran out and no other', async () => {
    const [paid, left, waiting] = [await shop.order(), await shop.order(), await shop.order()];
    shop.standIn.pay(paid.checkoutId);
    shop.standIn.payLater(waiting.checkoutId);
    // Inside the time a buyer has on the page, nothing is asked.
    shop.later(0, 0.5);
    const fresh = await shop.order();
    expect(await sweep()).toMatchObject({ asked: 0, changed: 0 });

    shop.later(0, 0.2);
    expect(await sweep()).toEqual({
      asked: 3,
      changed: 2,
      abandoned: 0,
      settled: 0,
      waiting: 0,
      refunded: 0,
      unsent: 0,
      events: 0,
      failed: 0,
    });
    expect(await status(paid)).toBe('paid');
    expect(await status(left)).toBe('expired');
    expect(await status(waiting)).toBe('created');
    expect(await status(fresh)).toBe('created');
  });

  it('go on when one of them gets no answer, and are asked about again', async () => {
    const [one, other] = [await shop.order(), await shop.order()];
    shop.later(0, 1);
    const { stripe } = shop.deps;
    const deaf: PaymentSource = {
      ...stripe,
      payment: (ref) =>
        'checkoutId' in ref && ref.checkoutId === one.checkoutId
          ? Promise.reject(new StripeApiError(500, 'api_error', null, null))
          : stripe.payment(ref),
    };
    const result = await sweep({ ...shop.deps, stripe: deaf });
    expect(result.failed).toBe(1);
    expect(await status(one)).toBe('created');
    expect(await status(other)).toBe('expired');
    expect(await sweep()).toMatchObject({ failed: 0 });
    expect(await status(one)).toBe('expired');
  });

  it('look at each before they look at any again', async () => {
    const [looked, second, third] = [await shop.order(), await shop.order(), await shop.order()];
    for (const { checkoutId } of [looked, second, third]) shop.standIn.payLater(checkoutId);
    shop.later(0, 1);
    await syncPayment(shop.deps, { checkoutId: looked.checkoutId }, 'request');
    const next = await unpaidPages(shop.app, shop.now, 2);
    expect(next.map(({ orderId }) => orderId)).toEqual([second.orderId, third.orderId]);
  });

  it('end the orders that never had a page, or one that Stripe does not know, after a day', async () => {
    const [never, unknown] = [await shop.order(), await shop.order()];
    await shop.sql`
      UPDATE orders SET stripe_checkout_session_id = NULL WHERE id = ${never.orderId}
    `;
    await shop.sql`
      UPDATE orders SET stripe_checkout_session_id = 'cs_test_of_an_old_key'
      WHERE id = ${unknown.orderId}
    `;
    shop.later(0, 23);
    expect(await sweep()).toMatchObject({ abandoned: 0, failed: 0 });
    shop.later(0, 2);
    expect(await sweep()).toMatchObject({ abandoned: 2, failed: 0 });
    expect(await status(never)).toBe('expired');
    expect(await status(unknown)).toBe('expired');
  });

  it('are never ended by that when they were paid', async () => {
    const order = await shop.order();
    shop.standIn.pay(order.checkoutId);
    await shop.hearAll();
    await shop.sql`
      UPDATE orders SET created_at = created_at - interval '3 days' WHERE id = ${order.orderId}
    `;
    expect(await expireAbandonedOrders(shop.app, shop.now, [order.checkoutId])).toBe(0);
    expect(await status(order)).toBe('paid');
  });

  it('are also those whose event its own job gave up on', async () => {
    const order = await shop.order();
    shop.standIn.pay(order.checkoutId);
    const [event] = shop.news();
    if (!event) throw new Error('no event');
    await storeStripeEvent(shop.app, {
      eventId: event.id,
      type: event.type,
      payload: event,
      now: shop.now,
    });
    // The order itself was looked at in the meantime; the event is still open.
    shop.later(1, 1);
    expect(await sweep()).toMatchObject({ events: 0 });
    shop.later(0, 2);
    expect(await sweep()).toMatchObject({ events: 1 });
    expect(await handleStripeEvent(shop.deps, event.id, shop.context)).toBeNull();
    expect(await status(order)).toBe('paid');
  });
});
