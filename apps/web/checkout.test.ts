import { Writable } from 'node:stream';

import {
  copyOf,
  createRateLimiter,
  createSessionStore,
  issueConsoleInvite,
  migrate,
  setSwitch,
  syncPayment,
} from '@sp/db';
import { seedStreamer } from '@sp/db/fixtures';
import {
  createLogger,
  deviceHash,
  generateKeyEntry,
  hashIp,
  parseKeyring,
  rateLimitHash,
  readDeviceCookie,
  serializeCodeCookie,
} from '@sp/domain';
import { StripeStandIn } from '@sp/integrations/fixtures';
import { stripeClient } from '@sp/integrations/stripe';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  earlierTry,
  paymentPage,
  payRoute,
  seenNow,
  summaryTexts,
  whyBack,
  type CheckoutDeps,
} from './lib/checkout';
import { startMessageQueue, type MessageQueue } from './lib/message-queue';

/**
 * From the summary to Stripe's payment page and back (plan 6.1 steps 3 to 6), through the route the
 * form posts to: on a real database and job queue, as the app role, with the stand-in for Stripe.
 */

const ORIGIN = 'https://streamerpay.example';
const START = new Date('2027-05-01T18:00:00.000Z');
const MINUTE = 60_000;
const ADDRESS = '203.0.113.9';
/** For a test that goes on to pay many times, on a busy machine. */
const SLOW = { timeout: 30_000 };

describe('from the summary to the payment page and back', () => {
  const db = useTestDatabase();
  const ipHash = parseKeyring(generateKeyEntry(2), { min: 32, max: 64 }, 'IP_HASH_KEYS');
  let now = START;
  const standIn = new StripeStandIn({ clock: () => now });
  let app: postgres.Sql;
  let queue: MessageQueue;
  let logged: string[];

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
    await db.sql`UPDATE games SET status = 'on_sale' WHERE slug IN ('horror', 'cozy')`;
    await seedStreamer(db.sql, 'maya');
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await queue.stop();
    await app.end({ timeout: 5 });
    await standIn.close();
  });
  beforeEach(async () => {
    now = START;
    logged = [];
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
    clientIp: () => ADDRESS,
    origin: ORIGIN,
    clock: () => now,
    logger: createLogger(
      { level: 'debug' },
      new Writable({
        write(chunk: Buffer, _encoding, done) {
          logged.push(chunk.toString());
          done();
        },
      }),
    ),
    ...over,
  });

  interface Buyer {
    id: string;
    email: string;
    /** Their session's cookie. */
    session: string;
  }
  let buyers = 0;
  const newBuyer = async (): Promise<Buyer> => {
    const email = `buyer.${(buyers += 1)}@buyer.test`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    const id = user?.id ?? '';
    const { token } = await createSessionStore(app).signIn({ userId: id, method: 'email_code' });
    return { id, email, session: `__Host-sp_session=${token}` };
  };
  const BY_LINK = { code: 'MAYA', source: 'link', tag: 'video-7' } as const;
  const [codeCookie = ''] = serializeCodeCookie(BY_LINK, 600).split(';');

  /** What the summary sends: the horror game with Maya's code, unless said. */
  const FORM = { ...seenNow(2699n, 'MAYA'), lives: 'elsewhere' };
  const request = (cookies: readonly string[], form: Record<string, string>, slug = 'horror') =>
    new Request(`${ORIGIN}/checkout/${slug}/pay`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: ORIGIN,
        cookie: cookies.join('; '),
      },
      body: new URLSearchParams(form).toString(),
    });
  /** Presses "Continue to payment", and says where that leads. */
  const press = async (
    buyer: Buyer | null,
    {
      form = {},
      cookies = [codeCookie],
      slug,
      over,
    }: {
      form?: Partial<typeof FORM & { consent: string }>;
      cookies?: string[];
      slug?: string;
      over?: Partial<CheckoutDeps>;
    } = {},
  ) => {
    const sent = buyer ? [buyer.session, ...cookies] : cookies;
    const response = await payRoute(() => deps(over))(
      request(sent, { ...FORM, ...form }, slug),
      slug ?? 'horror',
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('cache-control')).toBe('no-store');
    return {
      to: response.headers.get('location') ?? '',
      setCookie: response.headers.get('set-cookie'),
    };
  };
  const GO = '/checkout/horror/go';

  const ordersOf = (buyer: Buyer) => db.sql`
    SELECT * FROM orders WHERE buyer_user_id = ${buyer.id} ORDER BY created_at, id
  `;
  /** Their only order. */
  const orderOf = async (buyer: Buyer) => {
    const [order, ...others] = await ordersOf(buyer);
    expect(others).toEqual([]);
    if (!order) throw new Error('no order');
    return order;
  };
  const pageOf = async (buyer: Buyer): Promise<string> =>
    String((await orderOf(buyer)).stripe_checkout_session_id);
  const sessionsMade = () =>
    standIn.calls.filter(({ call }) => call === 'POST /v1/checkout/sessions');

  it('opens the order, has Stripe make its page exactly as the plan says, and leads there', async () => {
    const buyer = await newBuyer();
    const made = sessionsMade().length;
    const { to, setCookie } = await press(buyer);
    expect(to).toBe(GO);

    const order = await orderOf(buyer);
    expect(order).toMatchObject({
      status: 'created',
      checkout_attempt: 1,
      price_cents: '2699',
      code_source: 'link',
      tracking_tag: 'video-7',
      withdrawal_consent_at: null,
      ip_hmac: hashIp(ipHash, ADDRESS).hash,
      ip_country: null,
    });
    // Plan 6.1 step 5, to the letter.
    const [asked, ...more] = sessionsMade().slice(made);
    expect(more).toEqual([]);
    expect(asked?.idempotencyKey).toBe(`checkout:${order.id}:1`);
    expect(asked?.params).toEqual({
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
      customer_email: buyer.email,
      client_reference_id: order.id,
      metadata: { order_id: order.id },
      payment_intent_data: { metadata: { order_id: order.id } },
      // 30 minutes, and one more for the clocks.
      expires_at: String((START.getTime() + 31 * MINUTE) / 1000),
      success_url: `${ORIGIN}/checkout/horror/thank-you`,
      cancel_url: `${ORIGIN}/checkout/horror?back=1&lives=elsewhere`,
    });

    // The browser has a device ID from now on (Cookie and Device Notice 3.1), of which the order
    // keeps the hash, and which nobody else ever sees.
    const device = readDeviceCookie(setCookie?.split(';')[0]);
    expect(device).toBeTruthy();
    expect(setCookie).toContain('Max-Age=7776000; HttpOnly; Secure; SameSite=Lax');
    expect(order.device_id).toBe(deviceHash(device ?? ''));
    expect(JSON.stringify([asked, logged, order])).not.toContain(device);
    // What is logged names nobody.
    expect(logged.join()).toContain('"outcome":"open"');
    for (const secret of [buyer.email, ADDRESS, buyer.session.split('=')[1]]) {
      expect(logged.join()).not.toContain(secret);
    }

    expect(await paymentPage(new Headers({ cookie: buyer.session }), 'horror', deps())).toEqual({
      stripe: standIn.sessions.get(await pageOf(buyer))?.url,
    });
  });

  it('keeps the device ID that a browser has', async () => {
    const buyer = await newBuyer();
    const device = 'A'.repeat(22);
    const { setCookie } = await press(buyer, {
      cookies: [codeCookie, `__Host-sp_device=${device}`],
    });
    expect(setCookie).toBeNull();
    expect((await orderOf(buyer)).device_id).toBe(deviceHash(device));
  });

  it('keeps the box of a buyer in the EU or the UK, with the version of its words', async () => {
    const buyer = await newBuyer();
    expect(await press(buyer, { form: { lives: 'eu_uk', consent: 'on' } })).toMatchObject({
      to: GO,
    });
    const order = await orderOf(buyer);
    expect(order.withdrawal_consent_at).toEqual(START);
    expect(order.snapshot).toMatchObject({
      withdrawal: { consented_at: START.toISOString(), version: '0.1.0-draft' },
      legal: {
        buyer_terms: '0.1.0-draft',
        refund_policy: '0.1.0-draft',
        game_licence: '0.1.0-draft',
      },
    });
    const cancel = sessionsMade().at(-1)?.params.cancel_url;
    expect(cancel).toBe(`${ORIGIN}/checkout/horror?back=1&lives=eu_uk`);

    // Ticked, and then said to live somewhere else: nobody was asked to.
    const other = await newBuyer();
    await press(other, { form: { lives: 'elsewhere', consent: 'on' } });
    expect((await orderOf(other)).withdrawal_consent_at).toBeNull();
    expect((await orderOf(other)).snapshot).toMatchObject({ withdrawal: null });
  });

  it('opens nothing without the answers, and says which one is missing', async () => {
    const buyer = await newBuyer();
    const page = '/checkout/horror';
    const without = async (form: Record<string, string>) => (await press(buyer, { form })).to;
    expect(await without({ lives: '' })).toBe(`${page}?problem=lives`);
    expect(await without({ lives: 'mars' })).toBe(`${page}?problem=lives`);
    expect(await without({ lives: 'eu_uk' })).toBe(`${page}?problem=consent&lives=eu_uk`);
    expect(await without({ lives: 'eu_uk', consent: 'yes' })).toBe(
      `${page}?problem=consent&lives=eu_uk`,
    );
    expect(await ordersOf(buyer)).toHaveLength(0);
    // Reading the form does not count as a try, and gives no device ID.
    expect(await db.sql`SELECT 1 FROM rate_limit_hits`).toHaveLength(0);
    expect((await press(buyer, { form: { lives: '' } })).setCookie).toBeNull();
  });

  it('sells nothing that the page did not show', SLOW, async () => {
    const buyer = await newBuyer();
    const CHANGED = '/checkout/horror?problem=changed&lives=elsewhere';
    for (const form of [
      { price: '2998' },
      { price: '-1' },
      { price: '2699.0' },
      { price: '' },
      { code: '' },
      { code: 'ALEX' },
      { texts: '1.0 1.0 1.0 1.0' },
    ]) {
      expect((await press(buyer, { form })).to, JSON.stringify(form)).toBe(CHANGED);
    }
    // The code was removed in another tab.
    expect((await press(buyer, { cookies: [] })).to).toBe(CHANGED);
    expect(await ordersOf(buyer)).toHaveLength(0);
    // Without a code, at the full price, it is sold.
    const full = { price: '2999', code: '' };
    expect((await press(buyer, { cookies: [], form: full })).to).toBe(GO);
    expect(await orderOf(buyer)).toMatchObject({ price_cents: '2999', code_source: 'none' });
  });

  it('leads back to the page wherever that says why nothing is sold', async () => {
    const buyer = await newBuyer();
    const page = '/checkout/horror';
    expect((await press(null)).to).toBe(page);
    expect((await press(buyer, { over: { stripe: null } })).to).toBe(page);
    expect((await press(buyer, { slug: 'szr' })).to).toBe('/checkout/szr');
    const unknown = await payRoute(() => deps())(request([buyer.session], FORM), 'chess');
    expect(unknown.status).toBe(404);
    // AT-27, of a game they have.
    const owner = await newBuyer();
    await press(owner);
    standIn.pay(await pageOf(owner));
    expect((await press(owner)).to).toBe(`${page}/thank-you`);
    expect((await press(owner)).to).toBe(page);
    expect(await copyOf(app, owner.id, 'horror')).toBe('bought');
  });

  it('sells nothing while a founder has the sales paused', async () => {
    const buyer = await newBuyer();
    const owner = { email: 'checkout.owner@example.test', now: new Date() };
    const { userId: founderId } = await issueConsoleInvite(db.sql, owner);
    const set = (isOn: boolean) =>
      setSwitch(app, 'checkout:horror', isOn, { founderId, reason: 'A wrong price' });
    await set(false);
    const made = sessionsMade().length;
    expect((await press(buyer)).to).toBe('/checkout/horror?problem=paused&lives=elsewhere');
    expect(sessionsMade()).toHaveLength(made);
    expect(await ordersOf(buyer)).toHaveLength(0);
    await set(true);
    expect((await press(buyer)).to).toBe(GO);
  });

  it('holds an account to ten tries an hour, and says how long to wait', SLOW, async () => {
    const buyer = await newBuyer();
    for (let i = 0; i < 10; i += 1) expect((await press(buyer)).to).toBe(GO);
    now = new Date(START.getTime() + 10 * MINUTE);
    const { to } = await press(buyer);
    expect(to).toMatch(/^\/checkout\/horror\?problem=limit&wait=\d+&lives=elsewhere$/);
    const query = Object.fromEntries(new URL(to, ORIGIN).searchParams);
    expect(earlierTry(query).notice).toMatch(
      /^Too many tries\. Wait \d+ minutes, then try again\.$/,
    );
    // Somebody else at the same address goes on.
    expect((await press(await newBuyer())).to).toBe(GO);
  });

  it('says so when Stripe makes no page, and the next press takes the same order on', async () => {
    const buyer = await newBuyer();
    standIn.fail(500, /POST \/v1\/checkout\/sessions$/, { times: 3 });
    expect((await press(buyer)).to).toBe('/checkout/horror?problem=unavailable&lives=elsewhere');
    expect(await orderOf(buyer)).toMatchObject({
      status: 'created',
      stripe_checkout_session_id: null,
    });
    expect(logged.join()).toContain('"event":"checkout.failed"');
    expect(logged.join()).not.toContain(buyer.email);
    // Nothing to pay yet, so the way on leads back.
    const headers = new Headers({ cookie: buyer.session });
    expect(await paymentPage(headers, 'horror', deps())).toEqual({ ours: '/checkout/horror' });

    expect((await press(buyer)).to).toBe(GO);
    expect(await orderOf(buyer)).toMatchObject({ checkout_attempt: 2 });
  });

  it('pressed again, closes the page before, so that there is one to pay on', async () => {
    const buyer = await newBuyer();
    await press(buyer);
    const first = await pageOf(buyer);
    expect((await press(buyer)).to).toBe(GO);
    const second = await pageOf(buyer);
    expect(second).not.toBe(first);
    expect(standIn.sessions.get(first)?.status).toBe('expired');
    expect(standIn.sessions.get(second)?.status).toBe('open');
    expect(await orderOf(buyer)).toMatchObject({ status: 'created', checkout_attempt: 2 });
  });

  it(
    'AT-12 two tabs that go on at the same moment leave one order and one page',
    SLOW,
    async () => {
      for (let i = 0; i < 3; i += 1) {
        const buyer = await newBuyer();
        const answers = await Promise.all([press(buyer), press(buyer)]);
        const order = await orderOf(buyer);
        const theirs = [...standIn.sessions.values()].filter(
          ({ metadata }) => metadata?.order_id === order.id,
        );
        expect(theirs.filter(({ status }) => status === 'open').map(({ id }) => id)).toEqual([
          order.stripe_checkout_session_id,
        ]);
        // One goes on. The other does as well, to the same page, or reads that it was overtaken.
        const ways = answers.map(({ to }) => to).sort();
        expect(ways).toContain(GO);
        for (const way of ways) {
          expect([GO, '/checkout/horror?problem=again&lives=elsewhere']).toContain(way);
        }
      }
    },
  );

  it('tells a tab that was overtaken, and closes the page it had made', async () => {
    const buyer = await newBuyer();
    const stripe = stripeClient(standIn.settings);
    let made = '';
    // While Stripe makes the page of the first tab, the second goes on.
    const slow: CheckoutDeps['stripe'] = {
      ...stripe,
      createCheckout: async (checkout) => {
        const page = await stripe.createCheckout(checkout);
        made = page.id;
        expect((await press(buyer)).to).toBe(GO);
        return page;
      },
    };
    expect((await press(buyer, { over: { stripe: slow } })).to).toBe(
      '/checkout/horror?problem=again&lives=elsewhere',
    );
    expect(standIn.sessions.get(made)?.status).toBe('expired');
    expect(await pageOf(buyer)).not.toBe(made);
  });

  it('asks nobody for money who has just paid on the page they had before', async () => {
    const buyer = await newBuyer();
    await press(buyer);
    standIn.pay(await pageOf(buyer));
    // Before Stripe's event has reached us.
    const made = sessionsMade().length;
    expect((await press(buyer)).to).toBe('/checkout/horror/thank-you');
    expect(sessionsMade()).toHaveLength(made);
    expect(await orderOf(buyer)).toMatchObject({ status: 'paid' });
    expect(await copyOf(app, buyer.id, 'horror')).toBe('bought');
  });

  it('AT-12 who pays on two pages all the same has one game, and the second payment back', async () => {
    const buyer = await newBuyer();
    await press(buyer);
    const first = await pageOf(buyer);
    // Stripe does not answer as the page before should be closed.
    standIn.fail(500, /\/expire$/, { times: 3 });
    expect((await press(buyer)).to).toBe(GO);
    expect(logged.join()).toContain('"event":"checkout.page_left_open"');
    const second = await pageOf(buyer);
    expect(standIn.sessions.get(first)?.status).toBe('open');

    standIn.pay(first);
    standIn.pay(second);
    const stripe = stripeClient(standIn.settings);
    const sync = (checkoutId: string) =>
      syncPayment({ sql: app, stripe, queue, clock: () => now }, { checkoutId }, 'request');
    await Promise.all([sync(first), sync(second)]);
    const order = await orderOf(buyer);
    expect(order).toMatchObject({ status: 'paid' });
    expect(await db.sql`SELECT 1 FROM entitlements WHERE user_id = ${buyer.id}`).toHaveLength(1);
    expect(
      await db.sql`SELECT path, reason, status FROM refunds WHERE order_id = ${order.id}`,
    ).toEqual([{ path: 'automatic', reason: 'paid_twice', status: 'succeeded' }]);
    const kept = [...standIn.charges.values()].filter(
      ({ metadata, refunded }) => metadata.order_id === order.id && !refunded,
    );
    expect(kept).toHaveLength(1);
  });

  describe('the way on, opened again', () => {
    const way = (buyer: Buyer | null) =>
      paymentPage(new Headers(buyer ? { cookie: buyer.session } : {}), 'horror', deps());

    it('leads to the page of an open order, and to ours where there is none', async () => {
      const buyer = await newBuyer();
      expect(await way(null)).toEqual({ ours: '/checkout/horror' });
      expect(await way(buyer)).toEqual({ ours: '/checkout/horror' });
      await press(buyer);
      const url = standIn.sessions.get(await pageOf(buyer))?.url;
      expect(url).toContain(standIn.origin);
      expect(await way(buyer)).toEqual({ stripe: url });

      standIn.fail(500, /GET/, { times: 3 });
      expect(await way(buyer)).toEqual({ ours: '/checkout/horror?problem=unavailable' });
      expect(await way(buyer)).toEqual({ stripe: url });
      standIn.pay(await pageOf(buyer));
      expect(await way(buyer)).toEqual({ ours: '/checkout/horror/thank-you' });
    });

    it('says when the time to pay has run out', async () => {
      const buyer = await newBuyer();
      await press(buyer);
      now = new Date(START.getTime() + 32 * MINUTE);
      expect(await way(buyer)).toEqual({ ours: '/checkout/horror?problem=expired' });
    });
  });

  it('knows why a buyer is back: a card that was refused, the time, or nothing', async () => {
    const buyer = await newBuyer();
    const back = () => whyBack(new Headers(), buyer.id, 'horror', deps());
    expect(await back()).toBeNull();
    await press(buyer);
    expect(await back()).toBeNull();
    standIn.decline(await pageOf(buyer));
    expect(await back()).toBe('declined');
    standIn.fail(500, /GET/, { times: 3 });
    expect(await back()).toBeNull();

    // A new page starts afresh.
    await press(buyer);
    expect(await back()).toBeNull();
    now = new Date(START.getTime() + 32 * MINUTE);
    expect(await back()).toBe('expired');
    await db.sql`UPDATE orders SET status = 'expired' WHERE buyer_user_id = ${buyer.id}`;
    expect(await back()).toBe('expired');

    now = START;
    const payer = await newBuyer();
    await press(payer);
    standIn.pay(await pageOf(payer));
    expect(await whyBack(new Headers(), payer.id, 'horror', deps())).toBe('paid');
  });
});

describe('what the checkout’s address says', () => {
  it('is only what we would say ourselves', () => {
    expect(earlierTry({})).toEqual({ missing: null, notice: null, lives: null, back: false });
    expect(earlierTry({ problem: 'consent', lives: 'eu_uk' })).toEqual({
      missing: 'consent',
      notice: null,
      lives: 'eu_uk',
      back: false,
    });
    expect(earlierTry({ problem: 'declined', back: '1' })).toMatchObject({
      missing: null,
      notice: 'Your payment didn’t go through. Nothing was charged. Try another card.',
      back: true,
    });
    for (const problem of ['toString', '__proto__', 'You won a prize', '']) {
      expect(earlierTry({ problem, lives: problem })).toMatchObject({ notice: null, lives: null });
    }
    const wait = (seconds: string) => earlierTry({ problem: 'limit', wait: seconds }).notice;
    expect(wait('1380')).toBe('Too many tries. Wait 23 minutes, then try again.');
    for (const odd of ['0', '-5', 'NaN', '1e99', 'soon']) {
      expect(wait(odd), odd).toMatch(
        /^Too many tries\. Wait (a minute|24 hours), then try again\.$/,
      );
    }
  });

  it('is said in the words of our own Withdrawal Wording', () => {
    const texts = summaryTexts();
    expect(texts.box).toBe(
      'I want the download to be available now, before my 14 days to withdraw are over. I understand that I lose my right to withdraw as soon as the download starts.',
    );
    expect(texts.button).toBe('Continue to payment');
    expect(texts.next).toMatch(/^Nothing is charged yet\./);
    expect(texts.agreed.map(({ title }) => title)).toEqual([
      'Buyer Terms',
      'Refund Policy',
      'Game Licence',
    ]);
    expect(texts.rights).toBe('/terms/withdrawal#s5');
  });
});
