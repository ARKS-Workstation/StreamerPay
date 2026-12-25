import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import Stripe from 'stripe';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { checkoutExpiry, readStripeWebhook, STRIPE_EVENTS } from '../stripe';

import { parseStripeForm, StripeStandIn } from './stripe-stand-in';

/** The stand-in is what every money test believes in, so it is held to what Stripe does. */

const NOW = new Date('2027-10-01T09:00:00Z');
let now = NOW;
const standIn = new StripeStandIn({ clock: () => now });
let sdk: Stripe;

beforeAll(async () => {
  const origin = new URL(await standIn.listen());
  sdk = new Stripe(standIn.secretKey, {
    host: origin.hostname,
    port: origin.port,
    protocol: 'http',
  });
});
afterAll(() => standIn.close());

const newSession = () =>
  sdk.checkout.sessions.create({
    mode: 'payment',
    line_items: [
      {
        quantity: 1,
        price_data: { currency: 'usd', unit_amount: 2699, product_data: { name: 'Game' } },
      },
    ],
    expires_at: Math.floor(checkoutExpiry(now).getTime() / 1000),
    customer_email: 'robin@buyer.test',
    success_url: 'http://store.example/thanks?session={CHECKOUT_SESSION_ID}',
    cancel_url: 'http://store.example/games/horror',
  });

const refusal = async (call: Promise<unknown>): Promise<{ status?: number; code?: string }> => {
  const error = await call.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(Stripe.errors.StripeError);
  const { statusCode, code } = error as Stripe.errors.StripeError;
  return { ...(statusCode ? { status: statusCode } : {}), ...(code ? { code } : {}) };
};

describe('the form Stripe is asked in', () => {
  it('is read back as the values that were sent', () => {
    expect(parseStripeForm('a=1&b[c]=2&b[d][e]=3&f[0]=x&f[1]=y&g[0][h]=z')).toEqual({
      a: '1',
      b: { c: '2', d: { e: '3' } },
      f: ['x', 'y'],
      g: [{ h: 'z' }],
    });
    expect(parseStripeForm('')).toEqual({});
  });
});

describe('the API', () => {
  it('refuses what Stripe refuses', async () => {
    expect(
      await refusal(sdk.checkout.sessions.create({ mode: 'payment', bogus: 1 } as never)),
    ).toEqual({
      status: 400,
      code: 'parameter_unknown',
    });
    const { id } = await newSession();
    expect(
      await refusal(sdk.checkout.sessions.retrieve(id, { expand: ['payment_intnt'] })),
    ).toMatchObject({ status: 400 });
    expect(
      await refusal(sdk.checkout.sessions.retrieve(id, { expand: ['a.b.c.d.e'] })),
    ).toMatchObject({ status: 400 });
    const charge = standIn.pay(id);
    expect(await refusal(sdk.refunds.create({ charge: charge.id, amount: 2700 }))).toMatchObject({
      status: 400,
    });
    standIn.dispute(charge.id);
    expect(await refusal(sdk.refunds.create({ charge: charge.id }))).toEqual({
      status: 400,
      code: 'charge_disputed',
    });
    expect(await refusal(sdk.payouts.list())).toMatchObject({ status: 404 });
  });

  it('pages through a list both ways, newest first', async () => {
    const made: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      now = new Date(NOW.getTime() + i * 1000);
      made.unshift(standIn.accountFee(100 + i).id);
    }
    const ids = (list: { data: { id: string }[] }) => list.data.map(({ id }) => id);
    const first = await sdk.balanceTransactions.list({ type: 'stripe_fee', limit: 3 });
    expect([ids(first), first.has_more]).toEqual([made.slice(0, 3), true]);
    const second = await sdk.balanceTransactions.list({
      type: 'stripe_fee',
      limit: 5,
      starting_after: made[2] ?? '',
    });
    expect([ids(second), second.has_more]).toEqual([made.slice(3), false]);
    // Backwards: the three that are just newer than the cursor, not the newest three.
    const newer = await sdk.balanceTransactions.list({
      type: 'stripe_fee',
      limit: 3,
      ending_before: made[5] ?? '',
    });
    expect([ids(newer), newer.has_more]).toEqual([made.slice(2, 5), true]);
    const all: string[] = [];
    for await (const { id } of sdk.balanceTransactions.list({ type: 'stripe_fee', limit: 2 }))
      all.push(id);
    expect(all).toEqual(made);
    const since = Math.floor(NOW.getTime() / 1000) + 5;
    expect(
      ids(await sdk.balanceTransactions.list({ type: 'stripe_fee', created: { gte: since } })),
    ).toEqual(made.slice(0, 2));
    now = NOW;
  });

  it('moves the money of a payment, a refund and a dispute on the balance', async () => {
    const paid = standIn.pay((await newSession()).id);
    const refund = standIn.refund(paid.id);
    standIn.failRefund(refund.id);
    const dispute = standIn.dispute(paid.id, { feeCents: 1500 });
    standIn.winDispute(dispute.id, { feeCents: 1500 });
    const moved = [...standIn.transactions.values()].filter(({ source }) =>
      [paid.id, refund.id, dispute.id].includes(String(source)),
    );
    expect(
      moved.map(({ reporting_category: what, amount, fee, net }) => [what, amount, fee, net]),
    ).toEqual([
      ['charge', 2699, 159, 2540],
      ['refund', -2699, 0, -2699],
      ['refund_failure', 2699, 0, 2699],
      ['dispute', -2699, 1500, -4199],
      ['dispute_reversal', 2699, -1500, 4199],
    ]);
  });
});

describe('events', () => {
  it('reach an address that asked for them, signed and in order, and not one that is switched off', async () => {
    const received: string[] = [];
    let answers = [500, 200];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const header = [request.headers['stripe-signature']].flat()[0];
        const read = readStripeWebhook(Buffer.concat(chunks), header, standIn.webhookSecret, now);
        received.push(read.ok ? read.event.type : read.reason);
        response.writeHead(answers.shift() ?? 200).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks/stripe`;
    const endpoint = standIn.addEndpoint(url, { deliver: true });
    try {
      const { id } = await newSession();
      const charge = standIn.pay(id);
      standIn.refund(charge.id);
      await standIn.delivered();
      // The first was refused once, so it came again; types nobody asked for never come.
      expect(received).toEqual([
        'checkout.session.completed',
        'checkout.session.completed',
        'charge.refunded',
      ]);
      answers = [];
      standIn.disableEndpoint(endpoint.id);
      standIn.expire((await newSession()).id);
      await standIn.delivered();
      expect(received).toHaveLength(3);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('are kept as they were when they happened', async () => {
    const { id } = await newSession();
    const charge = standIn.pay(id);
    standIn.refund(charge.id, { amount: 1000 });
    standIn.refund(charge.id);
    const refunded = standIn
      .eventsOf('charge.refunded')
      .map((event) => event.data.object as Stripe.Charge)
      .filter((object) => object.id === charge.id);
    expect(refunded.map(({ amount_refunded: amount }) => amount)).toEqual([1000, 2699]);
    expect(
      standIn.eventsOf().every(({ type }) => (STRIPE_EVENTS as readonly string[]).includes(type)),
    ).toBe(true);
  });
});

describe("Stripe's own page", () => {
  const press = (url: string, form: Record<string, string>) =>
    fetch(url, { method: 'POST', body: new URLSearchParams(form), redirect: 'manual' });

  it('lets the buyer pay, fail or go back, and closes after that', async () => {
    const { id, url } = await newSession();
    if (!url) throw new Error('no page');
    const shown = await (await fetch(url)).text();
    expect(shown).toContain('$26.99');
    expect(shown).toContain('robin@buyer.test');

    const back = await press(url, { action: 'leave' });
    expect([back.status, back.headers.get('location')]).toEqual([
      303,
      'http://store.example/games/horror',
    ]);
    expect(await (await press(url, { action: 'decline' })).text()).toContain(
      'Your card was declined',
    );
    expect(standIn.sessions.get(id)?.status).toBe('open');

    standIn.payAs(id, { taxCents: 243, card: { fingerprint: 'robinscard' } });
    const paid = await press(url, { action: 'pay', name: 'Robin <b>', country: 'us', state: 'WA' });
    expect([paid.status, paid.headers.get('location')]).toEqual([
      303,
      `http://store.example/thanks?session=${id}`,
    ]);
    expect(standIn.chargeOf(id)).toMatchObject({
      amount: 2942,
      billing_details: { name: 'Robin <b>', address: { country: 'US', state: 'WA' } },
      payment_method_details: { card: { fingerprint: 'robinscard' } },
    });
    expect((await fetch(url)).status).toBe(404);
  });
});
