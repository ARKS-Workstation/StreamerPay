import { randomUUID } from 'node:crypto';

import { cardFeeCents } from '@sp/domain';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { StripeStandIn } from './fixtures';
import {
  checkoutExpiry,
  isHandledStripeEvent,
  paymentOfEvent,
  readStripeWebhook,
  STRIPE_EVENTS,
  StripeApiError,
  stripeClient,
  type NewCheckout,
  type StripeClient,
} from './stripe';

const NOW = new Date('2027-10-01T09:00:00.500Z');
const later = (milliseconds: number) => new Date(NOW.getTime() + milliseconds);
const MINUTE = 60_000;

let now = NOW;
const standIn = new StripeStandIn({ clock: () => now });
let stripe: StripeClient;

beforeAll(async () => {
  await standIn.listen();
  stripe = stripeClient(standIn.settings);
});
afterEach(() => {
  now = NOW;
  standIn.recover();
  standIn.settlement = null;
  standIn.refundsPend = false;
});
afterAll(() => standIn.close());

const order = (change: Partial<NewCheckout> = {}): NewCheckout => ({
  orderId: randomUUID(),
  attempt: 1,
  productName: 'Horror game',
  priceCents: 2699n,
  taxBehavior: 'exclusive',
  email: 'robin@buyer.test',
  expiresAt: checkoutExpiry(NOW),
  successUrl: 'https://store.example/orders/1?session={CHECKOUT_SESSION_ID}',
  cancelUrl: 'https://store.example/games/horror',
  ...change,
});

/** The error a call ended in; it must be one of ours. */
const refusal = async (call: Promise<unknown>): Promise<StripeApiError> => {
  const error = await call.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(StripeApiError);
  return error as StripeApiError;
};

describe('a Checkout Session (plan 6.1 step 5, P6)', () => {
  it('asks for one game at our price, cards only, with tax worked out by Stripe', async () => {
    const wanted = order();
    const before = standIn.calls.length;
    const session = await stripe.createCheckout(wanted);

    expect(standIn.calls.slice(before)).toEqual([
      {
        call: 'POST /v1/checkout/sessions',
        idempotencyKey: `checkout:${wanted.orderId}:1`,
        params: {
          mode: 'payment',
          allowed_payment_method_types: ['card'],
          line_items: [
            {
              quantity: '1',
              price_data: {
                currency: 'usd',
                unit_amount: '2699',
                tax_behavior: 'exclusive',
                product_data: { name: 'Horror game', tax_code: 'txcd_10201000' },
              },
            },
          ],
          automatic_tax: { enabled: 'true' },
          adaptive_pricing: { enabled: 'false' },
          customer_email: 'robin@buyer.test',
          client_reference_id: wanted.orderId,
          metadata: { order_id: wanted.orderId },
          payment_intent_data: { metadata: { order_id: wanted.orderId } },
          // Half an hour, and a minute for the difference between two clocks.
          expires_at: String(Math.floor(NOW.getTime() / 1000) + 31 * 60),
          success_url: wanted.successUrl,
          cancel_url: wanted.cancelUrl,
        },
      },
    ]);
    expect(session).toEqual({
      id: expect.stringMatching(/^cs_test_/),
      orderId: wanted.orderId,
      status: 'open',
      paymentStatus: 'unpaid',
      currency: 'usd',
      totalCents: 2699n,
      taxCents: 0n,
      taxCountry: null,
      taxState: null,
      paymentIntentId: null,
      url: `${standIn.origin}/c/pay/${session.id}`,
      expiresAt: new Date('2027-10-01T09:31:00Z'),
    });
  });

  it('is the same one when the attempt is sent again, and a new one for the next attempt', async () => {
    const wanted = order();
    const first = await stripe.createCheckout(wanted);
    expect((await stripe.createCheckout(wanted)).id).toBe(first.id);
    expect((await stripe.createCheckout({ ...wanted, attempt: 2 })).id).not.toBe(first.id);
    // The same attempt with another price is a mistake of ours, and Stripe says so.
    const mixed = await refusal(stripe.createCheckout({ ...wanted, priceCents: 2999n }));
    expect(mixed).toMatchObject({ status: 400, type: 'idempotency_error' });
  });

  it('is made once, even when the answer to the first try is lost', async () => {
    const before = standIn.sessions.size;
    standIn.loseAnswer(/POST .*sessions$/);
    const session = await stripe.createCheckout(order());
    expect(session.status).toBe('open');
    expect(standIn.sessions.size).toBe(before + 1);
  });

  it('refuses a price that is no charge, before it asks', async () => {
    const before = standIn.calls.length;
    await expect(stripe.createCheckout(order({ priceCents: 0n }))).rejects.toThrow(RangeError);
    await expect(stripe.createCheckout(order({ priceCents: -1n }))).rejects.toThrow(RangeError);
    await expect(stripe.createCheckout(order({ priceCents: 2n ** 60n }))).rejects.toThrow(
      RangeError,
    );
    expect(standIn.calls.length).toBe(before);
  });

  it('closes when we ask, and says so when it was paid just before', async () => {
    const left = await stripe.createCheckout(order());
    expect(await stripe.expireCheckout(left.id)).toMatchObject({ status: 'expired', url: null });
    // Again, as a job that is run twice does.
    expect(await stripe.expireCheckout(left.id)).toMatchObject({ status: 'expired' });

    const paid = await stripe.createCheckout(order());
    standIn.pay(paid.id);
    expect(await stripe.expireCheckout(paid.id)).toMatchObject({
      status: 'complete',
      paymentStatus: 'paid',
    });
    const unknown = await refusal(stripe.expireCheckout('cs_test_nobody'));
    expect(unknown).toMatchObject({ status: 404, code: 'resource_missing' });
    expect((await refusal(stripe.checkout('cs_test_nobody'))).status).toBe(404);
  });

  it('closes by itself when its time is up', async () => {
    const session = await stripe.createCheckout(order());
    now = later(30 * MINUTE);
    expect((await stripe.checkout(session.id)).status).toBe('open');
    now = later(31 * MINUTE);
    expect((await stripe.checkout(session.id)).status).toBe('expired');
  });

  it('keeps the state only where it decides the tax', async () => {
    const places = [
      { country: 'US', state: 'WA', keeps: ['US', 'WA'] },
      { country: 'CA', state: 'ON', keeps: ['CA', 'ON'] },
      { country: 'US', state: null, keeps: ['US', null] },
      { country: 'SE', state: 'Stockholm', keeps: ['SE', null] },
      // Nothing about an address may stand in the way of a payment.
      { country: 'Sweden', state: null, keeps: [null, null] },
      { country: 'US', state: 'x'.repeat(200), keeps: ['US', 'x'.repeat(64)] },
    ];
    for (const { country, state, keeps } of places) {
      const { id } = await stripe.createCheckout(order());
      standIn.pay(id, { country, state });
      const { taxCountry, taxState } = await stripe.checkout(id);
      expect([taxCountry, taxState]).toEqual(keeps);
    }
  });
});

describe('a payment as Stripe has it now (plan 5.2, 6.4)', () => {
  it('has no charge until someone paid', async () => {
    const { id } = await stripe.createCheckout(order());
    expect(await stripe.payment({ checkoutId: id })).toMatchObject({
      checkout: { status: 'open', paymentStatus: 'unpaid' },
      charge: null,
      refunds: [],
      disputes: [],
      warnings: [],
    });
    // A card that is refused is no payment either, and the page stays open.
    standIn.decline(id);
    const declined = await stripe.payment({ checkoutId: id });
    expect(declined).toMatchObject({ charge: null, failed: false });
    expect(declined?.checkout).toMatchObject({ status: 'open', paymentStatus: 'unpaid' });
    expect(declined?.checkout.paymentIntentId).toMatch(/^pi_/);
  });

  it('says how a payment ends that takes days, should such a method ever be switched on', async () => {
    const waiting = {
      checkout: { status: 'complete', paymentStatus: 'unpaid' },
      charge: null,
      failed: false,
    };
    const { id } = await stripe.createCheckout(order());
    standIn.payLater(id);
    expect(await stripe.payment({ checkoutId: id })).toMatchObject(waiting);
    standIn.settlePayment(id, 'succeeded');
    expect(await stripe.payment({ checkoutId: id })).toMatchObject({
      checkout: { status: 'complete', paymentStatus: 'paid' },
      charge: { status: 'succeeded' },
      failed: false,
    });

    const { id: never } = await stripe.createCheckout(order());
    standIn.payLater(never);
    expect(await stripe.payment({ checkoutId: never })).toMatchObject(waiting);
    standIn.settlePayment(never, 'failed');
    expect(await stripe.payment({ checkoutId: never })).toMatchObject({ ...waiting, failed: true });
  });

  it('says what was charged, the tax, the fee, the risk and the card', async () => {
    const wanted = order();
    const { id } = await stripe.createCheckout(wanted);
    const charge = standIn.pay(id, {
      taxCents: 243,
      country: 'US',
      state: 'WA',
      riskLevel: 'elevated',
      card: { fingerprint: 'cardofrobin' },
    });
    const facts = await stripe.payment({ checkoutId: id });
    expect(facts?.checkout).toMatchObject({
      orderId: wanted.orderId,
      paymentStatus: 'paid',
      totalCents: 2942n,
      taxCents: 243n,
      taxCountry: 'US',
      taxState: 'WA',
      paymentIntentId: charge.payment_intent,
      url: null,
    });
    expect(facts?.charge).toMatchObject({
      id: charge.id,
      status: 'succeeded',
      amountCents: 2942n,
      currency: 'usd',
      createdAt: new Date('2027-10-01T09:00:00Z'),
      riskLevel: 'elevated',
      cardFingerprint: 'cardofrobin',
    });
    const transaction = facts?.charge?.transaction;
    expect(transaction).toMatchObject({
      type: 'charge',
      reportingCategory: 'charge',
      amount: 2942n,
      fee: 171n,
      net: 2771n,
      currency: 'usd',
      exchangeRate: null,
      sourceId: charge.id,
    });
    expect(transaction && cardFeeCents(transaction)).toBe(171n);
  });

  it('takes the tax out of a price that holds it', async () => {
    const { id } = await stripe.createCheckout(order({ taxBehavior: 'inclusive' }));
    standIn.pay(id, { taxCents: 540, country: 'SE' });
    expect((await stripe.payment({ checkoutId: id }))?.checkout).toMatchObject({
      totalCents: 2699n,
      taxCents: 540n,
    });
  });

  it('has no fee yet in its first moments', async () => {
    const { id } = await stripe.createCheckout(order());
    const charge = standIn.pay(id, { settleLater: true });
    expect((await stripe.payment({ checkoutId: id }))?.charge).toMatchObject({
      status: 'succeeded',
      transaction: null,
    });
    standIn.settle(charge.id);
    const settled = await stripe.payment({ checkoutId: id });
    expect(settled?.charge?.transaction).toMatchObject({ fee: 159n });
  });

  it('gives the exchange rate as Stripe wrote it, digit by digit', async () => {
    standIn.settlement = { currency: 'aed', rate: 3.6725 };
    const { id } = await stripe.createCheckout(order());
    standIn.pay(id);
    const transaction = (await stripe.payment({ checkoutId: id }))?.charge?.transaction;
    expect(transaction).toMatchObject({
      currency: 'aed',
      amount: 9912n,
      fee: 584n,
      exchangeRate: '3.6725',
    });
    expect(transaction && cardFeeCents(transaction)).toBe(159n);
  });

  it('lists its refunds, disputes and warnings, found by any of its names', async () => {
    const wanted = order();
    const { id } = await stripe.createCheckout(wanted);
    const charge = standIn.pay(id);
    const warning = standIn.warn(charge.id);
    const part = standIn.refund(charge.id, { amount: 1000 });
    const dispute = standIn.dispute(charge.id, { amount: 1699, feeCents: 1500 });
    standIn.winDispute(dispute.id, { feeCents: 1500 });

    const facts = await stripe.payment({ checkoutId: id });
    const paymentIntentId = String(charge.payment_intent);
    expect(facts?.refunds).toEqual([
      {
        id: part.id,
        paymentIntentId,
        chargeId: charge.id,
        amountCents: 1000n,
        currency: 'usd',
        status: 'succeeded',
        refundId: null,
        failure: null,
        createdAt: new Date('2027-10-01T09:00:00Z'),
      },
    ]);
    expect(facts?.disputes).toMatchObject([
      {
        id: dispute.id,
        chargeId: charge.id,
        paymentIntentId,
        amountCents: 1699n,
        status: 'won',
        reason: 'fraudulent',
        answerBy: null,
        transactions: [
          {
            type: 'adjustment',
            reportingCategory: 'dispute',
            amount: -1699n,
            fee: 1500n,
            net: -3199n,
          },
          { reportingCategory: 'dispute_reversal', amount: 1699n, fee: -1500n, net: 3199n },
        ],
      },
    ]);
    expect(facts?.warnings).toMatchObject([{ id: warning.id, actionable: false }]);
    expect(await stripe.payment({ paymentIntentId })).toEqual(facts);
    expect(await stripe.payment({ chargeId: charge.id })).toEqual(facts);

    standIn.failRefund(part.id, 'expired_or_canceled_card');
    expect((await stripe.payment({ checkoutId: id }))?.refunds).toMatchObject([
      { id: part.id, status: 'failed', failure: 'expired_or_canceled_card' },
    ]);
  });

  it('is nothing of ours when it did not come from our checkout', async () => {
    const { id } = await stripe.createCheckout(order());
    const charge = standIn.pay(id);
    // As a founder can charge a card in the dashboard: no session leads to it.
    standIn.sessions.delete(id);
    expect(await stripe.payment({ chargeId: charge.id })).toBeNull();
    expect(await stripe.payment({ paymentIntentId: String(charge.payment_intent) })).toBeNull();
    charge.payment_intent = null;
    expect(await stripe.payment({ chargeId: charge.id })).toBeNull();
  });

  it('is for an order only when we said so ourselves', async () => {
    const wanted = order();
    const { id } = await stripe.createCheckout(wanted);
    const session = standIn.sessions.get(id);
    if (!session) throw new Error('no session');
    // The address of a payment link takes a `client_reference_id` from anybody who opens it.
    session.metadata = {};
    expect(session.client_reference_id).toBe(wanted.orderId);
    expect((await stripe.checkout(id)).orderId).toBeNull();
    session.metadata = { order_id: 'customer 12' };
    expect((await stripe.checkout(id)).orderId).toBeNull();
    session.metadata = { order_id: wanted.orderId.toUpperCase() };
    expect((await stripe.checkout(id)).orderId).toBe(wanted.orderId);
  });
});

describe('a refund (plan 5.5, P4)', () => {
  const paid = async () => {
    const wanted = order();
    const { id } = await stripe.createCheckout(wanted);
    const charge = standIn.pay(id);
    return { charge, orderId: wanted.orderId, paymentIntentId: String(charge.payment_intent) };
  };

  it('gives all of it back once, however often it is asked for', async () => {
    const { charge, orderId, paymentIntentId } = await paid();
    const refundId = randomUUID();
    const wanted = {
      ...{ refundId, tries: 0, orderId, paymentIntentId },
      reason: 'requested_by_customer',
    } as const;
    standIn.loseAnswer(/POST .*refunds$/);
    const refund = await stripe.refund(wanted);
    expect(refund).toMatchObject({
      paymentIntentId,
      chargeId: charge.id,
      amountCents: 2699n,
      status: 'succeeded',
      refundId,
    });
    expect((await stripe.refund(wanted)).id).toBe(refund.id);
    expect(charge.amount_refunded).toBe(2699);
    expect((await stripe.payment({ paymentIntentId }))?.refunds).toEqual([refund]);

    const again = await refusal(stripe.refund({ ...wanted, refundId: randomUUID() }));
    expect(again).toMatchObject({ status: 400, code: 'charge_already_refunded' });
  });

  it('is a request of its own once Stripe has said no, which it repeats to the same one', async () => {
    const { charge, orderId, paymentIntentId } = await paid();
    const wanted = { refundId: randomUUID(), tries: 0, orderId, paymentIntentId, reason: null };
    standIn.fail(500, /POST .*refunds$/, { retry: false });
    for (const _again of [1, 2]) {
      expect(await refusal(stripe.refund(wanted))).toMatchObject({ status: 500 });
    }
    expect(charge.amount_refunded).toBe(0);
    expect(await stripe.refund({ ...wanted, tries: 1 })).toMatchObject({
      ...{ status: 'succeeded', amountCents: 2699n, refundId: wanted.refundId },
    });
    // All that was left is gone, so not even another request gives it back twice.
    expect(await refusal(stripe.refund({ ...wanted, tries: 2 }))).toMatchObject({
      code: 'charge_already_refunded',
    });
  });

  it('can wait at the bank, and can come back', async () => {
    const { charge, orderId, paymentIntentId } = await paid();
    standIn.refundsPend = true;
    const wanted = { tries: 0, orderId, paymentIntentId, reason: 'duplicate' } as const;
    const refund = await stripe.refund({ ...wanted, refundId: randomUUID() });
    expect(refund.status).toBe('pending');
    standIn.failRefund(refund.id);
    expect((await stripe.payment({ paymentIntentId }))?.refunds).toMatchObject([
      { id: refund.id, status: 'failed' },
    ]);
    // The money is with us again, so it can be refunded again.
    expect(charge).toMatchObject({ amount_refunded: 0, refunded: false });
    const second = await stripe.refund({ ...wanted, refundId: randomUUID() });
    expect(second.id).not.toBe(refund.id);
  });
});

describe('the answer to a dispute (plan 6.7)', () => {
  const evidence = {
    productDescription: 'Horror game, a video game for computers.',
    serviceDate: 'October 1, 2027',
    accessActivityLog: '2027-10-01 09:00  Paid.',
    refundPolicyDisclosure: 'The policy gives the money back within 14 days.',
    uncategorizedText: 'Order 1',
  };
  const disputed = async (inquiry = false) => {
    const { id } = await stripe.createCheckout(order());
    const dispute = standIn.dispute(standIn.pay(id).id, { inquiry });
    return { dispute, disputeId: dispute.id };
  };
  const send = (disputeId: string, stage: 'inquiry' | 'dispute' = 'dispute') =>
    stripe.answerDispute({ disputeId, stage, evidence });

  it('goes to the bank at once, and only one time, however often it is sent', async () => {
    const { dispute, disputeId } = await disputed();
    standIn.loseAnswer(/POST .*disputes/);
    expect(await send(disputeId)).toBeNull();
    expect(await send(disputeId)).toBeNull();
    expect(dispute).toMatchObject({
      status: 'under_review',
      evidence: {
        product_description: evidence.productDescription,
        service_date: evidence.serviceDate,
        access_activity_log: evidence.accessActivityLog,
        refund_policy_disclosure: evidence.refundPolicyDisclosure,
        uncategorized_text: evidence.uncategorizedText,
      },
      evidence_details: { submission_count: 1 },
    });
  });

  it('is another one once a bank that only asked takes the money', async () => {
    const { dispute, disputeId } = await disputed(true);
    expect(await send(disputeId, 'inquiry')).toBeNull();
    expect(dispute.status).toBe('warning_under_review');
    standIn.withdraw(disputeId);
    expect(await send(disputeId)).toBeNull();
    expect(dispute).toMatchObject({
      ...{ status: 'under_review', evidence_details: { submission_count: 2 } },
    });
  });

  it('can be that the buyer keeps the money: the dispute is lost at once', async () => {
    const { dispute, disputeId } = await disputed();
    expect(await stripe.acceptDispute(disputeId)).toBeNull();
    expect(dispute.status).toBe('lost');
  });

  it('comes back with Stripe’s word when it is not taken, and throws when nobody answered', async () => {
    const { dispute, disputeId } = await disputed();
    standIn.loseDispute(disputeId);
    expect(await send(disputeId)).toBe('refused');
    expect(await stripe.acceptDispute(disputeId)).toBe('refused');
    expect(await stripe.acceptDispute('du_nobody')).toBe('resource_missing');
    expect(dispute.evidence_details.submission_count).toBe(0);

    const { disputeId: another } = await disputed();
    standIn.fail(503, /POST .*disputes/, { retry: false });
    expect(await refusal(send(another))).toMatchObject({ status: 503 });
    const wrongKey = stripeClient({ ...standIn.settings, secretKey: 'sk_test_another' });
    expect(await refusal(wrongKey.acceptDispute(another))).toMatchObject({ status: 401 });
  });

  it('can cost a fee, which comes without any money moving', async () => {
    const { disputeId, dispute } = await disputed();
    standIn.counterFeeCents = 1500;
    await send(disputeId);
    standIn.counterFeeCents = 0;
    const paid = await stripe.payment({ chargeId: String(dispute.charge) });
    expect(paid?.disputes[0]?.transactions).toMatchObject([
      { amount: -2699n, fee: 1500n },
      { amount: 0n, fee: 1500n },
    ]);
  });
});

describe('what Stripe refuses, or does not answer', () => {
  it('says which error it was, and nothing of what was sent', async () => {
    const wrongKey = stripeClient({ ...standIn.settings, secretKey: 'sk_test_another' });
    const refused = await refusal(wrongKey.createCheckout(order()));
    expect(refused).toMatchObject({ status: 401, type: 'invalid_request_error' });
    expect(refused.message).toMatch(
      /^Stripe answered 401 \(invalid_request_error\), request req_\w+$/,
    );

    const invalid = await refusal(stripe.createCheckout(order({ email: 'robin at buyer' })));
    expect(invalid).toMatchObject({ status: 400, code: 'email_invalid' });
    for (const text of [invalid.message, invalid.stack, JSON.stringify(invalid)]) {
      expect(text).not.toContain('robin');
    }
    expect(invalid.cause).toBeUndefined();

    const early = await refusal(stripe.createCheckout(order({ expiresAt: later(29 * MINUTE) })));
    expect(early.status).toBe(400);
  });

  it('tries again when Stripe is down for a moment, and gives up after that', async () => {
    const { id } = await stripe.createCheckout(order());
    standIn.fail(503, /GET .*sessions/);
    expect((await stripe.checkout(id)).id).toBe(id);
    standIn.fail(503, /GET .*sessions/, { retry: false });
    expect(await refusal(stripe.checkout(id))).toMatchObject({ status: 503, type: 'api_error' });
    standIn.fail(429, /GET .*sessions/, { retry: false });
    expect(await refusal(stripe.checkout(id))).toMatchObject({ status: 429, code: 'rate_limit' });

    const nowhere = stripeClient({ secretKey: 'sk_test_x', origin: 'http://127.0.0.1:9' });
    const silent = await refusal(nowhere.checkout(id));
    expect(silent).toMatchObject({ status: null });
    expect(silent.message).toMatch(/^Stripe gave no answer \(\w+\)$/);
  });
});

describe('what moved on our balance (plan 5.7)', () => {
  it('comes page by page, the newest first, all of it or from a moment on', async () => {
    const own = new StripeStandIn({ clock: () => now });
    await own.listen();
    try {
      const early = Array.from({ length: 120 }, (_, i) => own.accountFee(i + 1).id);
      now = later(24 * 60 * MINUTE);
      const late = [own.payout(5000), own.accountFee(7)].map(({ id }) => id);
      const client = stripeClient(own.settings);
      const read = async (since: Date | null) => {
        const pages: string[][] = [];
        for await (const page of client.balanceTransactions(since)) {
          pages.push(page.map(({ id }) => id));
        }
        return pages;
      };
      const all = [...early, ...late].reverse();
      expect(await read(null)).toEqual([all.slice(0, 100), all.slice(100)]);
      expect(await read(now)).toEqual([[...late].reverse()]);
      expect(await read(later(48 * 60 * MINUTE))).toEqual([[]]);
    } finally {
      await own.close();
    }
  });
});

describe('our webhook, as Stripe has it (plan 3.8)', () => {
  it('says whether each address is switched on, and for which events', async () => {
    const endpoint = standIn.addEndpoint('https://store.example/webhooks/stripe');
    const other = standIn.addEndpoint('https://other.example/hook', { events: ['*'] });
    standIn.disableEndpoint(other.id);
    expect(await stripe.webhookEndpoints()).toEqual([
      { id: other.id, url: 'https://other.example/hook', enabled: false, events: ['*'] },
      {
        id: endpoint.id,
        url: 'https://store.example/webhooks/stripe',
        enabled: true,
        events: [...STRIPE_EVENTS],
      },
    ]);
  });

  it('handles the events the plan lists (6.4), and no others', () => {
    expect([...STRIPE_EVENTS].sort()).toEqual(
      [
        'checkout.session.completed',
        'checkout.session.async_payment_succeeded',
        'checkout.session.async_payment_failed',
        'checkout.session.expired',
        'charge.refunded',
        'refund.updated',
        'refund.failed',
        'charge.dispute.created',
        'charge.dispute.funds_withdrawn',
        'charge.dispute.funds_reinstated',
        'charge.dispute.closed',
        'radar.early_fraud_warning.created',
      ].sort(),
    );
    expect(isHandledStripeEvent('charge.refunded')).toBe(true);
    expect(isHandledStripeEvent('charge.succeeded')).toBe(false);
  });

  it('believes an event only by its signature, on the bytes as they came', async () => {
    const { id } = await stripe.createCheckout(order());
    standIn.pay(id);
    const [event] = standIn.eventsOf('checkout.session.completed').slice(-1);
    if (!event) throw new Error('no event');
    const { body, signature } = standIn.signed(event);
    const read = (
      text: string,
      header: string | undefined,
      secret = standIn.webhookSecret,
      at = NOW,
    ) => readStripeWebhook(Buffer.from(text), header, secret, at);

    expect(read(body, signature)).toEqual({
      ok: true,
      event: { id: event.id, type: 'checkout.session.completed', payload: JSON.parse(body) },
    });
    const refused = { ok: false, reason: 'signature' };
    expect(read(body, undefined)).toEqual(refused);
    expect(read(body, '')).toEqual(refused);
    expect(read(body, 't=1,v1=00')).toEqual(refused);
    expect(read(body, 'nonsense')).toEqual(refused);
    expect(read(body, signature, 'whsec_another')).toEqual(refused);
    expect(read(body.replace('paid', 'free'), signature)).toEqual(refused);
    // The same words written another way are other bytes.
    expect(read(JSON.stringify(JSON.parse(body), null, 1), signature)).toEqual(refused);
    // Five minutes, and no longer: a captured message is worth nothing later.
    expect(read(body, signature, undefined, later(300_000))).toMatchObject({ ok: true });
    expect(read(body, signature, undefined, later(301_000))).toEqual(refused);
  });

  it('takes nothing for an event that is not one, although we signed it', () => {
    const sent = (text: string) =>
      readStripeWebhook(Buffer.from(text), standIn.sign(text), standIn.webhookSecret, NOW);
    for (const text of [
      '{}',
      '[]',
      'null',
      '"evt_1"',
      '{"id":"evt_1"}',
      '{"type":"charge.refunded"}',
      '{"id":"ch_1","type":"charge.refunded"}',
      '{"id":"evt_1","type":"Charge refunded!"}',
      '{"id":"evt_1","type":"charge.refunded"',
    ]) {
      expect(sent(text), text).toEqual({ ok: false, reason: 'not_an_event' });
    }
    expect(sent('{"id":"evt_1","type":"charge.refunded"}')).toMatchObject({ ok: true });
  });
});

describe('which payment an event is about', () => {
  it('is named by every kind of event we handle', async () => {
    const { id } = await stripe.createCheckout(order());
    const charge = standIn.pay(id);
    const paymentIntentId = String(charge.payment_intent);
    const left = await stripe.createCheckout(order());
    standIn.expire(left.id);
    const slow = await stripe.createCheckout(order());
    standIn.payLater(slow.id);
    standIn.settlePayment(slow.id, 'failed');
    const slower = await stripe.createCheckout(order());
    standIn.payLater(slower.id);
    standIn.settlePayment(slower.id, 'succeeded');
    standIn.warn(charge.id);
    standIn.failRefund(standIn.refund(charge.id).id);
    standIn.winDispute(standIn.dispute(charge.id).id);

    const last = new Map(standIn.eventsOf().map((event) => [event.type, event]));
    expect([...last.keys()].sort()).toEqual([...STRIPE_EVENTS].sort());
    const about = Object.fromEntries(
      [...last].map(([type, event]) => [type, paymentOfEvent(event)]),
    );
    expect(about).toEqual({
      'checkout.session.completed': { checkoutId: slower.id },
      'checkout.session.async_payment_succeeded': { checkoutId: slower.id },
      'checkout.session.async_payment_failed': { checkoutId: slow.id },
      'checkout.session.expired': { checkoutId: left.id },
      'charge.refunded': { paymentIntentId },
      'refund.updated': { paymentIntentId },
      'refund.failed': { paymentIntentId },
      'charge.dispute.created': { paymentIntentId },
      'charge.dispute.funds_withdrawn': { paymentIntentId },
      'charge.dispute.funds_reinstated': { paymentIntentId },
      'charge.dispute.closed': { paymentIntentId },
      'radar.early_fraud_warning.created': { paymentIntentId },
    });
  });

  it('falls back to the charge, and to nothing', () => {
    const event = (object: unknown) => ({ data: { object } });
    expect(paymentOfEvent(event({ object: 'charge', id: 'ch_1', payment_intent: null }))).toEqual({
      chargeId: 'ch_1',
    });
    expect(
      paymentOfEvent(event({ object: 'radar.early_fraud_warning', id: 'issfr_1', charge: 'ch_1' })),
    ).toEqual({ chargeId: 'ch_1' });
    for (const other of [
      null,
      {},
      { data: null },
      event(null),
      event('ch_1'),
      event({ object: 'payout', id: 'po_1' }),
      event({ object: 'charge', id: '../1' }),
    ]) {
      expect(paymentOfEvent(other)).toBeNull();
    }
  });
});
