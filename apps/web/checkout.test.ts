import { Writable } from 'node:stream';

import { createSessionStore, issueConsoleInvite, migrate, setSwitch } from '@sp/db';
import { seedOrder, seedStreamer } from '@sp/db/fixtures';
import {
  createLogger,
  deviceHash,
  generateKeyEntry,
  hashIp,
  parseKeyring,
  readDeviceCookie,
  serializeCodeCookie,
} from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { earlierTry, payRoute, seenNow, summaryTexts, type CheckoutDeps } from './lib/checkout';
import { startMessageQueue, type MessageQueue } from './lib/message-queue';

/**
 * The last step before the payment (plan 6.1 steps 3 and 4), through the route the form posts to: on
 * a real database and job queue, as the app role.
 */

const ORIGIN = 'https://streamerpay.example';
const START = new Date('2027-05-01T18:00:00.000Z');
const ADDRESS = '203.0.113.9';
/** For a test that goes on to pay many times, on a busy machine. */
const SLOW = { timeout: 30_000 };

describe('the last step before the payment', () => {
  const db = useTestDatabase();
  const ipHash = parseKeyring(generateKeyEntry(2), { min: 32, max: 64 }, 'IP_HASH_KEYS');
  let now = START;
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
    await db.sql`UPDATE games SET status = 'on_sale' WHERE slug IN ('horror', 'cozy')`;
    await seedStreamer(db.sql, 'maya');
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await queue.stop();
    await app.end({ timeout: 5 });
  });
  beforeEach(async () => {
    now = START;
    logged = [];
    await db.sql`TRUNCATE rate_limit_hits`;
  });

  const deps = (over: Partial<CheckoutDeps> = {}): CheckoutDeps => ({
    sql: app,
    sessions: createSessionStore(app),
    queue: async () => queue,
    // It has no page of ours to close here.
    stripe: { expireCheckout: () => Promise.reject(new Error('Stripe is not asked')) },
    ipHash: () => ipHash,
    clientIp: () => ADDRESS,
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
  /** Where the button leads for now, once the order is open. */
  const OPENED = '/checkout/horror?problem=unavailable&lives=elsewhere';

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
  it('opens the order at the price on the page, and gives the browser its device ID', async () => {
    const buyer = await newBuyer();
    const { to, setCookie } = await press(buyer);
    // There is no page to pay on yet, and nothing was charged.
    expect(to).toBe(OPENED);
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
    // From now on (Cookie and Device Notice 3.1). The order keeps the hash, and nobody else ever
    // sees the ID.
    const device = readDeviceCookie(setCookie?.split(';')[0]);
    expect(device).toBeTruthy();
    expect(setCookie).toContain('Max-Age=7776000; HttpOnly; Secure; SameSite=Lax');
    expect(order.device_id).toBe(deviceHash(device ?? ''));
    expect(JSON.stringify([logged, order])).not.toContain(device);
    // What is logged names nobody.
    expect(logged.join()).toContain('"outcome":"open"');
    for (const secret of [buyer.email, ADDRESS, buyer.session.split('=')[1]]) {
      expect(logged.join()).not.toContain(secret);
    }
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
      to: OPENED.replace('elsewhere', 'eu_uk'),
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
    // Nothing was opened, so the browser gets no device ID.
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
    expect((await press(buyer, { cookies: [], form: full })).to).toBe(OPENED);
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
    await seedOrder(db.sql, { buyer: { userId: owner.id } });
    expect((await press(owner)).to).toBe(page);
    expect(await ordersOf(owner)).toHaveLength(1);
  });

  it('sells nothing while a founder has the sales paused', async () => {
    const buyer = await newBuyer();
    const owner = { email: 'checkout.owner@example.test', now: new Date() };
    const { userId: founderId } = await issueConsoleInvite(db.sql, owner);
    const set = (isOn: boolean) =>
      setSwitch(app, 'checkout:horror', isOn, { founderId, reason: 'A wrong price' });
    await set(false);
    expect((await press(buyer)).to).toBe('/checkout/horror?problem=paused&lives=elsewhere');
    expect(await ordersOf(buyer)).toHaveLength(0);
    await set(true);
    expect((await press(buyer)).to).toBe(OPENED);
  });
});

describe('what the checkout’s address says', () => {
  it('is only what we would say ourselves', () => {
    expect(earlierTry({})).toEqual({ missing: null, notice: null, lives: null });
    expect(earlierTry({ problem: 'consent', lives: 'eu_uk' })).toEqual({
      missing: 'consent',
      notice: null,
      lives: 'eu_uk',
    });
    expect(earlierTry({ problem: 'unavailable' }).notice).toBe(
      'We couldn’t open the payment page. Nothing was charged. Try again in a minute.',
    );
    for (const problem of ['toString', '__proto__', 'You won a prize', '']) {
      expect(earlierTry({ problem, lives: problem })).toMatchObject({ notice: null, lives: null });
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
