import { randomUUID } from 'node:crypto';

import { migrate, pgBossPolicy, STRIPE_EVENT_JOB, STRIPE_EVENT_POLICY } from '@sp/db';
import { checkoutExpiry, STRIPE_EVENTS, stripeClient } from '@sp/integrations/stripe';
import { StripeStandIn } from '@sp/integrations/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startJobQueue, type JobQueue } from './queue';
import { buildServer, type ApiServer } from './server';
import { stripeWebhook } from './stripe-webhook';

const NOW = new Date('2027-10-01T09:00:10Z');

describe('POST /webhooks/stripe (plan 3.3, 6.4)', () => {
  const db = useTestDatabase();
  const standIn = new StripeStandIn({ clock: () => NOW });
  let queue: JobQueue;
  let app: ApiServer;

  beforeAll(async () => {
    await migrate(db.url);
    await standIn.listen();
    queue = await startJobQueue(
      db.url,
      [{ name: STRIPE_EVENT_JOB, policy: pgBossPolicy(STRIPE_EVENT_POLICY) }],
      { onError: () => undefined },
    );
    app = buildServer({
      logLevel: 'silent',
      webhooks: stripeWebhook({
        sql: db.sql,
        queue,
        secret: standIn.webhookSecret,
        clock: () => NOW,
      }),
    });
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await app?.close();
    await queue?.stop();
    await standIn.close();
  });

  const deliver = (body: string, signature: string | undefined) =>
    app.inject({
      method: 'POST',
      url: '/webhooks/stripe',
      payload: body,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        ...(signature === undefined ? {} : { 'stripe-signature': signature }),
      },
    });

  /** One event of every type we handle, from payments that went every way there is. */
  const everyEvent = async () => {
    const stripe = stripeClient(standIn.settings);
    const open = async () => {
      const { id } = await stripe.createCheckout({
        orderId: randomUUID(),
        attempt: 1,
        productName: 'Horror game',
        priceCents: 2699n,
        taxBehavior: 'exclusive',
        email: 'robin@buyer.test',
        expiresAt: checkoutExpiry(NOW),
        successUrl: 'https://store.example/thanks',
        cancelUrl: 'https://store.example/',
      });
      return id;
    };
    const charge = standIn.pay(await open());
    standIn.warn(charge.id);
    standIn.failRefund(standIn.refund(charge.id).id);
    standIn.winDispute(standIn.dispute(charge.id).id);
    standIn.expire(await open());
    for (const result of ['succeeded', 'failed'] as const) {
      const slow = await open();
      standIn.payLater(slow);
      standIn.settlePayment(slow, result);
    }
    return STRIPE_EVENTS.map((type) => {
      const [event] = standIn.eventsOf(type);
      if (!event) throw new Error(`no ${type}`);
      return event;
    });
  };

  const jobsFor = (eventId: string) => db.sql<
    { data: { requestId: string; payload: { eventId: string } }; retry_limit: number }[]
  >`
    SELECT data, retry_limit FROM pgboss.job
    WHERE name = ${STRIPE_EVENT_JOB} AND data->'payload'->>'eventId' = ${eventId}
  `;

  it('stores every type we handle and queues its job, once, however often it comes', async () => {
    for (const event of await everyEvent()) {
      const { body, signature } = standIn.signed(event);
      const response = await deliver(body, signature);
      expect([event.type, response.statusCode]).toEqual([event.type, 200]);
      expect(response.json()).toEqual({ received: true, stored: true });
      const [stored] = await db.sql`SELECT * FROM stripe_events WHERE event_id = ${event.id}`;
      expect(stored).toEqual({
        event_id: event.id,
        type: event.type,
        payload: JSON.parse(body),
        received_at: NOW,
        processed_at: null,
      });

      const again = await deliver(body, standIn.sign(body));
      expect(again.statusCode).toBe(200);
      expect(again.json()).toEqual({ received: true, stored: false });
      const jobs = await jobsFor(event.id);
      expect(jobs).toEqual([
        {
          data: {
            requestId: response.headers['x-request-id'],
            payload: { eventId: event.id },
          },
          // The worker's policy, whoever made the queue.
          retry_limit: STRIPE_EVENT_POLICY.retryLimit,
        },
      ]);
    }
  });

  it('takes one of two copies that arrive at the same moment', async () => {
    const event = { ...standIn.eventsOf('charge.refunded')[0], id: 'evt_twice' };
    const body = JSON.stringify(event);
    const answers = await Promise.all(
      [1, 2, 3, 4].map(async () => (await deliver(body, standIn.sign(body))).json()),
    );
    expect(answers.filter(({ stored }) => stored === true)).toHaveLength(1);
    expect(answers.every(({ received }) => received === true)).toBe(true);
    expect(await jobsFor('evt_twice')).toHaveLength(1);
  });

  it('answers 400 to a bad signature or a body that is no event, and stores nothing', async () => {
    const body = JSON.stringify({ id: 'evt_forged', type: 'charge.refunded', data: {} });
    const other = new StripeStandIn({ clock: () => NOW });
    const old = new Date(NOW.getTime() - 301_000);
    const refused = [
      deliver(body, undefined),
      deliver(body, ''),
      deliver(body, 't=1,v1=00'),
      deliver(body, other.sign(body)),
      deliver(body, standIn.sign(body, old)),
      deliver(body.replace('refunded', 'disputed'), standIn.sign(body)),
      // The signature is over the bytes as they came, not over what they mean.
      deliver(body.replace(',', ', '), standIn.sign(body)),
    ];
    for (const response of await Promise.all(refused)) {
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('invalid_signature');
    }
    for (const text of ['not json', '[]', '{"id":"evt_forged"}']) {
      const response = await deliver(text, standIn.sign(text));
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('invalid_request');
    }
    expect(await db.sql`SELECT 1 FROM stripe_events WHERE event_id = 'evt_forged'`).toEqual([]);
  });

  it('thanks Stripe for the types we do not handle, and drops them', async () => {
    const [event] = standIn.eventsOf('payment_intent.succeeded');
    if (!event) throw new Error('no event');
    const { body, signature } = standIn.signed(event);
    const response = await deliver(body, signature);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ received: true, stored: false });
    expect(await jobsFor(event.id)).toEqual([]);
  });

  it('is told to come again while the event cannot be queued, and then nothing is stored', async () => {
    const down = buildServer({
      logLevel: 'silent',
      webhooks: stripeWebhook({
        sql: db.sql,
        queue: { ...queue, send: () => Promise.reject(new Error('the queue is away')) },
        secret: standIn.webhookSecret,
        clock: () => NOW,
      }),
    });
    const body = JSON.stringify({ id: 'evt_later', type: 'charge.refunded', data: {} });
    const send = (server: ApiServer) =>
      server.inject({
        method: 'POST',
        url: '/webhooks/stripe',
        payload: body,
        headers: { 'content-type': 'application/json', 'stripe-signature': standIn.sign(body) },
      });
    expect((await send(down)).statusCode).toBe(500);
    expect(await db.sql`SELECT 1 FROM stripe_events WHERE event_id = 'evt_later'`).toEqual([]);
    expect((await send(app)).json()).toEqual({ received: true, stored: true });
    await down.close();
  });

  it('writes nothing about the buyer into the log', async () => {
    const lines: string[] = [];
    const logged = buildServer({
      logLevel: 'trace',
      logStream: { write: (line) => void lines.push(line) },
      webhooks: stripeWebhook({
        sql: db.sql,
        queue,
        secret: standIn.webhookSecret,
        clock: () => NOW,
      }),
    });
    const [event] = standIn.eventsOf('checkout.session.completed');
    const body = JSON.stringify({ ...event, id: 'evt_logged' });
    expect(body).toContain('Robin Example');
    const send = (signature: string) =>
      logged.inject({
        method: 'POST',
        url: '/webhooks/stripe',
        payload: body,
        headers: { 'content-type': 'application/json', 'stripe-signature': signature },
      });
    expect((await send(standIn.sign(body))).statusCode).toBe(200);
    expect((await send('t=1,v1=00')).statusCode).toBe(400);
    const text = lines.join('\n');
    expect(text).toContain('evt_logged');
    expect(text).toContain('refused a Stripe webhook');
    expect(text).not.toMatch(/Robin|buyer\.test|"country"|cs_test_/);
    await logged.close();
  });
});
