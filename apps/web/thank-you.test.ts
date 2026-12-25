import { createRateLimiter, createSessionStore, MESSAGE_SEND_JOB, migrate } from '@sp/db';
import { seedOrder } from '@sp/db/fixtures';
import {
  createLogger,
  generateKeyEntry,
  parseKeyring,
  rateLimitHash,
  serializeCodeCookie,
} from '@sp/domain';
import { StripeStandIn } from '@sp/integrations/fixtures';
import { stripeClient } from '@sp/integrations/stripe';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { payRoute, seenNow, type CheckoutDeps } from './lib/checkout';
import { startMessageQueue, type MessageQueue } from './lib/message-queue';
import { orderStanding, standingRoute } from './lib/thank-you';

/**
 * How an order stands once its buyer is back from the payment page (plan 6.1 step 7, design 7.2 Order
 * status): on a real database and job queue, as the app role, with the stand-in for Stripe.
 */

const ORIGIN = 'https://streamerpay.example';
const START = new Date('2027-05-01T18:00:00.000Z');

describe('how an order stands after the payment page', () => {
  const db = useTestDatabase();
  const ipHash = parseKeyring(generateKeyEntry(2), { min: 32, max: 64 }, 'IP_HASH_KEYS');
  let now = START;
  const standIn = new StripeStandIn({ clock: () => now });
  let app: postgres.Sql;
  let queue: MessageQueue;

  beforeAll(async () => {
    vi.stubEnv('APP_ENV', 'test');
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    queue = await startMessageQueue(app, () => undefined);
    await standIn.listen();
    await db.sql`UPDATE games SET status = 'on_sale' WHERE slug = 'horror'`;
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await queue.stop();
    await app.end({ timeout: 5 });
    await standIn.close();
  });
  beforeEach(async () => {
    now = START;
    standIn.recover();
    await db.sql`TRUNCATE rate_limit_hits`;
  });

  const deps = (over: Partial<CheckoutDeps> = {}): CheckoutDeps => ({
    sql: app,
    sessions: createSessionStore(app),
    limiter: createRateLimiter(app, (scope, value) => rateLimitHash(ipHash, scope, value)),
    queue: async () => queue,
    stripe: stripeClient(standIn.settings),
    ipHash: () => ipHash,
    clientIp: () => '203.0.113.9',
    origin: ORIGIN,
    clock: () => now,
    logger: createLogger({ level: 'silent' }),
    ...over,
  });

  interface Buyer {
    id: string;
    session: string;
  }
  let buyers = 0;
  /** Somebody at Stripe's page for the horror game. */
  const buyer = async (): Promise<Buyer & { page: string }> => {
    const email = `buyer.${(buyers += 1)}@buyer.test`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    const id = user?.id ?? '';
    const { token } = await createSessionStore(app).signIn({ userId: id, method: 'email_code' });
    const session = `__Host-sp_session=${token}`;
    const form = { ...seenNow(2999n, null), lives: 'eu_uk', consent: 'on' };
    const answer = await payRoute(() => deps())(
      new Request(`${ORIGIN}/checkout/horror/pay`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: session },
        body: new URLSearchParams(form).toString(),
      }),
      'horror',
    );
    expect(answer.headers.get('location')).toBe('/checkout/horror/go');
    return { id, session, page: await pageOf(id) };
  };
  const pageOf = async (userId: string): Promise<string> => {
    const [order] = await db.sql<{ page: string }[]>`
      SELECT stripe_checkout_session_id AS page FROM orders WHERE buyer_user_id = ${userId}
      ORDER BY created_at DESC LIMIT 1
    `;
    return order?.page ?? '';
  };
  const standing = (userId: string, over?: Partial<CheckoutDeps>, patienceMs?: number) =>
    orderStanding(new Headers(), userId, 'horror', deps(over), patienceMs);

  it('is theirs as soon as Stripe says so, before any event has reached us', async () => {
    const { id, page } = await buyer();
    // Whoever only opens the page has paid nothing by it.
    expect(await standing(id)).toEqual({ state: 'unpaid' });
    standIn.pay(page, { country: 'SE', state: null, taxCents: 750 });
    const [licence] = await Promise.all([standing(id), standing(id)]);
    expect(licence).toEqual({
      state: 'paid',
      copy: { licenceId: expect.any(String) as string, builds: [], endsWithdrawal: true },
    });
    expect(
      await db.sql`SELECT status, tax_country FROM orders WHERE buyer_user_id = ${id}`,
    ).toEqual([{ status: 'paid', tax_country: 'SE' }]);
    // One licence and one receipt, however often it is asked.
    expect(await standing(id)).toEqual(licence);
    expect(await db.sql`SELECT 1 FROM entitlements WHERE user_id = ${id}`).toHaveLength(1);
    expect(
      await db.sql`
        SELECT 1 FROM pgboss.job j JOIN messages m ON j.data->'payload'->>'messageId' = m.id::text
        JOIN orders o ON o.id = m.order_id
        WHERE o.buyer_user_id = ${id} AND j.name = ${MESSAGE_SEND_JOB}
      `,
    ).toHaveLength(1);
  });

  it('says when nothing came of it', async () => {
    const late = await buyer();
    now = new Date(START.getTime() + 32 * 60_000);
    expect(await standing(late.id)).toEqual({ state: 'expired' });
    now = START;
    const slow = await buyer();
    standIn.payLater(slow.page);
    // A method that takes days: the money is on its way.
    expect(await standing(slow.id)).toEqual({ state: 'confirming' });
    standIn.settlePayment(slow.page, 'failed');
    expect(await standing(slow.id)).toEqual({ state: 'failed' });
  });

  it('waits while Stripe says nothing, and does not keep the page waiting', async () => {
    const { id, page } = await buyer();
    standIn.pay(page);
    standIn.fail(500, /GET/, { times: 3 });
    expect(await standing(id)).toEqual({ state: 'confirming' });
    const silent = {
      ...stripeClient(standIn.settings),
      payment: () => new Promise<never>(() => undefined),
    };
    const began = performance.now();
    expect(await standing(id, { stripe: silent }, 50)).toEqual({ state: 'confirming' });
    expect(performance.now() - began).toBeLessThan(2_000);
    expect(await standing(id)).toMatchObject({ state: 'paid' });
  });

  it('is between two pages while they go on to pay again', async () => {
    const { id } = await buyer();
    await db.sql`UPDATE orders SET stripe_checkout_session_id = NULL WHERE buyer_user_id = ${id}`;
    expect(await standing(id)).toEqual({ state: 'confirming' });
  });

  it('is told by the library once it was given back, and is nothing without an order', async () => {
    for (const status of ['refunded', 'disputed', 'dispute_lost'] as const) {
      const { buyerUserId } = await seedOrder(db.sql, { status });
      expect(await standing(buyerUserId), status).toEqual({ state: 'over' });
    }
    const { buyerUserId } = await seedOrder(db.sql, { game: 'cozy' });
    expect(await standing(buyerUserId)).toBeNull();
  });

  describe('the question that the waiting page asks', () => {
    const ask = async (cookie: string, slug = 'horror', over?: Partial<CheckoutDeps>) => {
      const request = new Request(`${ORIGIN}/checkout/${slug}/status`, {
        method: 'POST',
        headers: { cookie },
      });
      const response = await standingRoute(() => deps(over))(request, slug);
      return { code: response.status, body: (await response.json()) as object };
    };

    it('is answered in one word, for the person who is signed in', async () => {
      const { session, page } = await buyer();
      expect(await ask(session)).toEqual({ code: 200, body: { state: 'unpaid' } });
      standIn.pay(page);
      expect(await ask(session)).toEqual({ code: 200, body: { state: 'paid' } });
      const [codeCookie = ''] = serializeCodeCookie(
        { code: 'MAYA', source: 'link', tag: null },
        600,
      ).split(';');
      expect(await ask(codeCookie)).toMatchObject({
        code: 401,
        body: { error: { code: 'signed_out' } },
      });
      expect(await ask(session, 'chess')).toMatchObject({ code: 404 });
      expect(await ask(session, 'cozy')).toEqual({ code: 200, body: { state: 'none' } });
    });

    it('does not ask Stripe any more once it comes too often', { timeout: 30_000 }, async () => {
      const { session, page } = await buyer();
      const asked = () => standIn.calls.filter(({ call }) => call.startsWith('GET')).length;
      for (let i = 0; i < 40; i += 1) await ask(session);
      standIn.pay(page);
      const before = asked();
      expect(await ask(session)).toEqual({ code: 200, body: { state: 'confirming' } });
      expect(asked()).toBe(before);
      now = new Date(START.getTime() + 61_000);
      expect(await ask(session)).toEqual({ code: 200, body: { state: 'paid' } });
    });
  });
});
