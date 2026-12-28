import { snapshot as termsOf } from '@sp/config';
import { readOrderSnapshot, type CheckoutFacts, type KeyedHash } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { closeAccount } from './closing';
import { seedOrder, seedStreamer, type SeededStreamer } from './fixtures';
import { MESSAGE_SEND_JOB, type TransactionalQueue } from './messages';
import { followOrder } from './order-state';
import {
  checkoutOrder,
  keepPaymentPage,
  openOrder,
  type OpenedOrder,
  type OrderToOpen,
} from './orders';
import { syncPayment, type PaymentSource } from './payments';
import { atOnce, recordReferralVoid, useMigratedDatabase } from './test-helpers';

/** Opening an order (plan 6.1 step 3, 6.2, 6.3) on a real database, as the app role. */

const START = new Date('2027-05-01T18:00:00.000Z');
const LIST = 2999n;
const WITH_CODE = 2699n;
const hash = (letter: string) => letter.repeat(64);
const LEGAL = { buyerTerms: '1.0', refundPolicy: '1.1', gameLicence: '1.2' };

describe('opening an order (plan 6.1 step 3)', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  let maya: SeededStreamer;
  let alex: SeededStreamer;

  const jobs: string[] = [];
  const queue: TransactionalQueue = {
    send: async (name) => {
      jobs.push(name);
      return 'job';
    },
  };
  /** Stripe: which pages it was asked to close, and how they stand. */
  const closed: string[] = [];
  let pages: PaymentSource;
  const page = (id: string, status = 'expired'): CheckoutFacts => ({
    id,
    orderId: null,
    status,
    paymentStatus: 'unpaid',
    currency: 'usd',
    totalCents: null,
    taxCents: null,
    taxCountry: null,
    taxState: null,
    paymentIntentId: null,
    url: null,
    expiresAt: START,
  });

  beforeAll(async () => {
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    await db.sql`UPDATE games SET status = 'on_sale'`;
    alex = await seedStreamer(db.sql, 'alex');
    maya = await seedStreamer(db.sql, 'maya', { invitedBy: alex });
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(() => {
    jobs.length = 0;
    closed.length = 0;
    pages = {
      payment: async () => null,
      expireCheckout: async (id) => {
        closed.push(id);
        return page(id);
      },
      refund: () => Promise.reject(new Error('no refund is asked for here')),
    };
  });

  let buyers = 0;
  async function newBuyer(): Promise<string> {
    const email = `buyer.${(buyers += 1)}@buyer.test`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    return user?.id ?? '';
  }

  const BY_LINK = { code: 'maya', source: 'link', tag: 'video-7' } as const;
  /** Goes on to pay, without a code unless said; the page said what the server finds. */
  function open(
    buyerUserId: string,
    { at = START, ...wanted }: Partial<OrderToOpen> & { at?: Date } = {},
  ): Promise<OpenedOrder> {
    const { code = null, terms = termsOf('horror') } = wanted;
    return openOrder(
      { sql: app, stripe: pages, queue, clock: () => at },
      {
        buyerUserId,
        terms,
        code,
        seen: code
          ? { priceCents: WITH_CODE, code: code.code.toUpperCase() }
          : { priceCents: BigInt(terms.list_price_cents), code: null },
        legal: LEGAL,
        withdrawal: null,
        from: { ip: [], ipCountry: null, deviceHash: null },
        ...wanted,
      },
      'request-1',
    );
  }
  /** As `open`, for a buyer whom nothing keeps from paying. */
  async function opened(buyerUserId: string, wanted?: Parameters<typeof open>[1]) {
    const result = await open(buyerUserId, wanted);
    if (result.result !== 'open') throw new Error(`not open: ${result.result}`);
    return result.order;
  }
  const rows = (buyerUserId: string) => db.sql`
    SELECT * FROM orders WHERE buyer_user_id = ${buyerUserId} ORDER BY id
  `;
  const givePage = (orderId: string, id: string) =>
    app`UPDATE orders SET stripe_checkout_session_id = ${id} WHERE id = ${orderId}`;

  it('keeps the price, the code, whose sale it is and every term of that moment', async () => {
    const buyer = await newBuyer();
    const ip: KeyedHash[] = [
      { hash: hash('a'), keyVersion: 3 },
      { hash: hash('b'), keyVersion: 2 },
    ];
    const consentedAt = new Date('2027-05-01T17:59:58.000Z');
    const order = await opened(buyer, {
      code: BY_LINK,
      withdrawal: { consentedAt, version: '2.0' },
      from: { ip, ipCountry: 'SE', deviceHash: hash('d') },
    });
    expect(order).toMatchObject({
      attempt: 1,
      startedAt: START,
      gameTitle: 'Horror game',
      email: 'buyer.1@buyer.test',
    });
    const [row, ...others] = await rows(buyer);
    expect(others).toEqual([]);
    expect(row).toMatchObject({
      id: order.id,
      status: 'created',
      code_source: 'link',
      tracking_tag: 'video-7',
      checkout_attempt: 1,
      list_price_cents: '2999',
      discount_cents: '300',
      price_cents: '2699',
      stripe_checkout_session_id: null,
      ip_hmac: hash('a'),
      ip_key_version: 3,
      ip_hmac_earlier: [hash('b')],
      ip_country: 'SE',
      device_id: hash('d'),
      withdrawal_consent_at: consentedAt,
      created_at: START,
      paid_at: null,
    });
    const terms = termsOf('horror');
    const kept = readOrderSnapshot(row?.snapshot);
    expect(kept).toEqual(order.snapshot);
    expect(kept).toEqual({
      termsVersion: terms.terms_version,
      game: 'horror',
      listPriceCents: LIST,
      discountBps: 1000n,
      discountCents: 300n,
      priceCents: WITH_CODE,
      code: { id: expect.any(String), code: 'MAYA', creatorId: maya.creatorId, source: 'link' },
      trackingTag: 'video-7',
      // Alex had invited Maya.
      referrerCreatorId: alex.creatorId,
      rates: {
        creator_bps: 3000n,
        platform_bps: 500n,
        referral_bps: 500n,
        boost_creator_bps: 5000n,
      },
      boostSales: 5,
      refundWindowDays: 14,
      refundMaxPlayMinutes: 120,
      legal: LEGAL,
      withdrawal: { consentedAt, version: '2.0' },
    });
  });

  it('is the list price without a code, and names nobody', async () => {
    const buyer = await newBuyer();
    const { snapshot } = await opened(buyer);
    expect(snapshot).toMatchObject({
      priceCents: LIST,
      discountBps: 0n,
      code: null,
      trackingTag: null,
      referrerCreatorId: null,
      withdrawal: null,
    });
    expect(await rows(buyer)).toMatchObject([
      { creator_code_id: null, code_source: 'none', tracking_tag: null, discount_cents: '0' },
    ]);
  });

  it('AT-27 is one for a buyer and a game: they come back to the same, with a new page', async () => {
    const buyer = await newBuyer();
    const first = await opened(buyer, { code: BY_LINK, from: from('a') });
    await givePage(first.id, 'cs_test_first');
    const at = new Date(START.getTime() + 60_000);
    const again = await opened(buyer, { code: BY_LINK, from: from('b'), at });
    expect(again).toEqual({ ...first, attempt: 2, startedAt: at });
    // The page they had is closed, and says nothing about the order any more.
    expect(closed).toEqual(['cs_test_first']);
    expect(await rows(buyer)).toMatchObject([
      {
        status: 'created',
        checkout_attempt: 2,
        stripe_checkout_session_id: null,
        created_at: START,
        // Where they pay from is where they are now.
        device_id: hash('b'),
      },
    ]);
    // Another game is another order.
    const cozy = await opened(buyer, { terms: termsOf('cozy') });
    expect(cozy.attempt).toBe(1);
    expect(await rows(buyer)).toHaveLength(2);
  });
  const from = (letter: string) => ({ ip: [], ipCountry: null, deviceHash: hash(letter) });

  it('ends, and a new one takes its place, once anything in it would be different', async () => {
    const buyer = await newBuyer();
    const box = (version: string, at = START) => ({ consentedAt: at, version });
    const steps: Parameters<typeof open>[1][] = [
      { code: BY_LINK },
      { code: { ...BY_LINK, code: 'ALEX' } },
      { code: { ...BY_LINK, code: 'ALEX', source: 'typed', tag: null } },
      {},
      { terms: { ...termsOf('horror'), terms_version: 'next' } },
      { legal: { ...LEGAL, refundPolicy: '2.0' } },
      { withdrawal: box('1.0') },
      { withdrawal: box('1.1') },
    ];
    let before = '';
    for (const [index, step] of steps.entries()) {
      const order = await opened(buyer, step);
      expect(order.id, `step ${index}`).not.toBe(before);
      expect(order.attempt).toBe(1);
      before = order.id;
      await givePage(order.id, `cs_test_step_${index}`);
    }
    // The box ticked again is the same agreement, and its first moment stays.
    const later = await opened(buyer, {
      withdrawal: box('1.1', new Date(START.getTime() + 9_000)),
    });
    expect(later).toMatchObject({ id: before, attempt: 2 });
    const all = await rows(buyer);
    expect(all.map(({ status }) => status)).toEqual([
      ...steps.slice(1).map(() => 'expired'),
      'created',
    ]);
    expect(all.at(-1)).toMatchObject({ withdrawal_consent_at: START });
    // Each page was closed as its order made way, and an order that ended still has its own.
    expect(closed).toEqual(steps.map((_step, index) => `cs_test_step_${index}`));
    expect(all[0]).toMatchObject({ stripe_checkout_session_id: 'cs_test_step_0' });
  });

  it('AT-12 two started at the same moment are one order, tried twice', async () => {
    const buyer = await newBuyer();
    const go = () => opened(buyer, { code: BY_LINK });
    const both = await atOnce(
      db.sql,
      (tx) => tx`SELECT FROM users WHERE id = ${buyer} FOR UPDATE`,
      [go, go],
    );
    expect(new Set(both.map(({ id }) => id)).size).toBe(1);
    expect(both.map(({ attempt }) => attempt).sort()).toEqual([1, 2]);
    expect(await rows(buyer)).toMatchObject([{ status: 'created', checkout_attempt: 2 }]);
  });

  it('AT-27 sells nobody a game that they have bought', async () => {
    for (const status of ['paid', 'partially_refunded', 'disputed'] as const) {
      const { buyerUserId } = await seedOrder(db.sql, { status });
      expect(await open(buyerUserId), status).toEqual({ result: 'owned' });
      expect(await rows(buyerUserId)).toHaveLength(1);
    }
    // Given back, it can be bought again (Buyer Terms 15.12).
    for (const status of ['refunded', 'dispute_lost', 'expired', 'failed'] as const) {
      const { buyerUserId } = await seedOrder(db.sql, { status });
      expect(await open(buyerUserId), status).toMatchObject({ result: 'open' });
    }
  });

  it('AT-27 sells it again while the money of the first is still on its way back (M2 review)', async () => {
    const { buyerUserId, orderId } = await seedOrder(db.sql, { at: START });
    await db.sql`
      INSERT INTO refunds (order_id, amount_cents, path, status)
      SELECT id, total_cents, 'self_serve', 'pending' FROM orders WHERE id = ${orderId}
    `;
    await app.begin((tx) => followOrder(tx, orderId, START));
    // This time with the code that they had forgotten (Buyer Terms 6.5).
    const again = await opened(buyerUserId, { code: BY_LINK });
    expect(again.snapshot).toMatchObject({ priceCents: WITH_CODE, code: { code: 'MAYA' } });
    expect(await rows(buyerUserId)).toMatchObject([
      { id: orderId, status: 'paid', given_back_at: START },
      { id: again.id, status: 'created', given_back_at: null },
    ]);
    // It is the one that the checkout goes on with, and shows.
    expect(await open(buyerUserId, { code: BY_LINK })).toMatchObject({
      ...{ result: 'open', order: { id: again.id, attempt: 2 } },
    });
    expect(await checkoutOrder(app, buyerUserId, 'horror')).toMatchObject({ id: again.id });
  });

  it('AT-25 takes nothing off for a streamer by any code of their own', async () => {
    await db.sql`
      INSERT INTO creator_codes (creator_id, code, is_primary) VALUES (${maya.creatorId}, 'MAYA_OLD', false)
    `;
    for (const code of ['MAYA', 'maya_old']) {
      const held = { code, source: 'typed', tag: null } as const;
      // Not even where the page had missed it.
      const seen = { priceCents: WITH_CODE, code: code.toUpperCase() };
      expect(await open(maya.userId, { code: held, seen })).toEqual({ result: 'changed' });
      const order = await opened(maya.userId, {
        code: held,
        seen: { priceCents: LIST, code: null },
      });
      expect(order.snapshot).toMatchObject({ priceCents: LIST, code: null });
    }
    // Another streamer's works for them as for anybody.
    const other = await opened(maya.userId, { code: { ...BY_LINK, code: 'ALEX' } });
    expect(other.snapshot.code).toMatchObject({ code: 'ALEX', creatorId: alex.creatorId });
  });

  it('is not opened at another price than the page said', async () => {
    const buyer = await newBuyer();
    const sam = await seedStreamer(db.sql, 'sam');
    const held = { ...BY_LINK, code: 'SAM' };
    const seen = { priceCents: WITH_CODE, code: 'SAM' };
    await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${sam.creatorId}`;
    expect(await open(buyer, { code: held, seen })).toEqual({ result: 'changed' });
    // The code was removed, or another taken, in another tab.
    expect(await open(buyer, { code: null, seen })).toEqual({ result: 'changed' });
    expect(await open(buyer, { code: BY_LINK, seen })).toEqual({ result: 'changed' });
    // The same price without the code it stood for is not the same offer either.
    expect(await open(buyer, { seen: { priceCents: LIST, code: 'SAM' } })).toEqual({
      result: 'changed',
    });
    expect(await rows(buyer)).toEqual([]);
  });

  it('is opened for a game that is sold, and not while its sales are paused', async () => {
    const buyer = await newBuyer();
    const setGame = (status: string) =>
      db.sql`UPDATE games SET status = ${status} WHERE slug = 'horror'`;
    try {
      for (const status of ['announced', 'retired']) {
        await setGame(status);
        expect(await open(buyer), status).toEqual({ result: 'not_sold' });
      }
    } finally {
      await setGame('on_sale');
    }
    const setSwitch = (isOn: boolean) =>
      db.sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`UPDATE runtime_switches SET is_on = ${isOn} WHERE name = 'checkout:horror'`;
      });
    try {
      await setSwitch(false);
      expect(await open(buyer)).toEqual({ result: 'paused' });
    } finally {
      await setSwitch(true);
    }
    expect(await rows(buyer)).toEqual([]);
    expect(await open(buyer)).toMatchObject({ result: 'open' });
  });

  it('gives away what a code takes everything off, without Stripe and with nothing to share', async () => {
    const buyer = await newBuyer();
    const waiting = await opened(buyer, { code: BY_LINK });
    await givePage(waiting.id, 'cs_test_before_free');
    const free = await open(buyer, {
      code: BY_LINK,
      terms: { ...termsOf('horror'), code_discount_bps: 10_000 },
      seen: { priceCents: 0n, code: 'MAYA' },
    });
    expect(free).toEqual({ result: 'free', orderId: expect.any(String) });
    const [, order] = await rows(buyer);
    expect(order).toMatchObject({
      status: 'paid',
      paid_at: START,
      price_cents: '0',
      total_cents: '0',
      tax_cents: '0',
      n_cents: '0',
      attribution: 'free_copy',
      stripe_checkout_session_id: null,
    });
    expect(
      await db.sql`SELECT kind, status, order_id FROM entitlements WHERE user_id = ${buyer}`,
    ).toEqual([{ kind: 'purchase', status: 'active', order_id: order?.id }]);
    expect(await db.sql`SELECT template_id FROM messages WHERE order_id = ${order?.id}`).toEqual([
      { template_id: 'receipt' },
    ]);
    expect(jobs).toEqual([MESSAGE_SEND_JOB]);
    expect(
      await db.sql`SELECT FROM ledger_entry_groups WHERE order_id = ${order?.id}`,
    ).toHaveLength(0);
    expect(await db.sql`SELECT order_is_open(${order?.id}) AS open`).toEqual([{ open: false }]);
    // It is theirs, as if they had paid.
    expect(await open(buyer)).toEqual({ result: 'owned' });
  });

  it('is agreeing to the Buyer Terms: to each version once, from the moment it is opened', async () => {
    const buyer = await newBuyer();
    const agreed = () => db.sql`
      SELECT document, version, accepted_at FROM terms_acceptances
      WHERE user_id = ${buyer} ORDER BY accepted_at
    `;
    // Nothing is bought, so nothing is agreed to (Buyer Terms 7.2).
    await open(buyer, { seen: { priceCents: 1n, code: null } });
    expect(await agreed()).toEqual([]);
    const later = (minutes: number) => new Date(START.getTime() + minutes * 60_000);
    await opened(buyer);
    await opened(buyer, { at: later(1) });
    const first = { document: 'buyer', version: '1.0', accepted_at: START };
    expect(await agreed()).toEqual([first]);
    // A new version is agreed to anew before the next order (22.2).
    const legal = { ...LEGAL, buyerTerms: '1.1' };
    await opened(buyer, { legal, at: later(2) });
    expect(await agreed()).toEqual([
      first,
      { document: 'buyer', version: '1.1', accepted_at: later(2) },
    ]);
  });

  it('goes on where Stripe does not close the earlier page, and says which', async () => {
    const buyer = await newBuyer();
    const first = await opened(buyer);
    await givePage(first.id, 'cs_test_stays');
    pages.expireCheckout = () => Promise.reject(new Error('no answer'));
    expect(await open(buyer)).toMatchObject({
      result: 'open',
      order: { id: first.id, attempt: 2 },
      leftOpen: 'cs_test_stays',
    });
  });

  it('makes way for the one they paid a moment ago, on the page they had', async () => {
    const buyer = await newBuyer();
    const first = await opened(buyer, { code: BY_LINK });
    await givePage(first.id, 'cs_test_paid');
    const paid: CheckoutFacts = {
      ...page('cs_test_paid', 'complete'),
      orderId: first.id,
      paymentStatus: 'paid',
      totalCents: 2914n,
      taxCents: 215n,
      paymentIntentId: 'pi_paid',
    };
    pages.expireCheckout = async () => paid;
    // They took the code off in another tab, so this is another order.
    expect(await open(buyer)).toEqual({ result: 'paid', checkoutId: 'cs_test_paid' });
    expect((await rows(buyer)).map(({ status }) => status)).toEqual(['expired', 'created']);

    const charge = {
      id: 'ch_paid',
      status: 'succeeded',
      amountCents: 2914n,
      currency: 'usd',
      createdAt: START,
      riskLevel: 'normal',
      cardFingerprint: 'fp',
      transaction: null,
    } as const;
    const nothing = { failed: false, refunds: [], disputes: [], warnings: [] };
    pages.payment = async () => ({ ...nothing, checkout: paid, charge });
    await syncPayment(
      { sql: app, stripe: pages, queue },
      { checkoutId: 'cs_test_paid' },
      'request-2',
    );
    expect((await rows(buyer)).map(({ status }) => status)).toEqual(['paid', 'expired']);
    expect(await open(buyer)).toEqual({ result: 'owned' });
  });

  it('keeps no referrer whose invitation does not count', async () => {
    const [lena, nils] = [await seedStreamer(db.sql, 'lena'), 'nils'];
    const invited = await seedStreamer(db.sql, nils, { invitedBy: lena });
    await recordReferralVoid(db.sql, invited.creatorId);
    const order = await opened(await newBuyer(), { code: { ...BY_LINK, code: 'NILS' } });
    expect(order.snapshot).toMatchObject({ code: { code: 'NILS' }, referrerCreatorId: null });
  });

  it('is opened for nobody whose account is gone', async () => {
    const buyer = await newBuyer();
    await closeAccount(app, { userId: buyer, scope: 'account', now: START });
    expect(await open(buyer)).toEqual({ result: 'no_account' });
    expect(await rows(buyer)).toEqual([]);
  });

  it('has the payment page of its latest try, and of no other', async () => {
    const buyer = await newBuyer();
    const keep = (attempt: number, checkoutId: string) =>
      keepPaymentPage(app, { orderId: first.id, attempt, checkoutId });
    const first = await opened(buyer);
    // The tab that went on later has the page that counts, whichever of them Stripe answers first.
    await opened(buyer);
    expect(await keep(1, 'cs_test_first')).toBe(false);
    expect(await keep(2, 'cs_test_second')).toBe(true);
    expect(await keep(2, 'cs_test_third')).toBe(false);
    expect(await checkoutOrder(app, buyer, 'horror')).toEqual({
      id: first.id,
      status: 'created',
      checkoutId: 'cs_test_second',
    });

    // Another order took its place while Stripe made the page.
    const next = await opened(buyer, { code: BY_LINK });
    expect(await keep(2, 'cs_test_late')).toBe(false);
    expect(await checkoutOrder(app, buyer, 'horror')).toMatchObject({
      id: next.id,
      checkoutId: null,
    });
    expect(await checkoutOrder(app, buyer, 'cozy')).toBeNull();
  });

  it('is shown as the one that is paid, whatever came after it', async () => {
    const { buyerUserId, orderId } = await seedOrder(db.sql, { at: START });
    const at = new Date(START.getTime() + 60_000);
    const later = { buyer: { userId: buyerUserId }, status: 'expired', at } as const;
    await seedOrder(db.sql, later);
    expect(await checkoutOrder(app, buyerUserId, 'horror')).toMatchObject({
      id: orderId,
      status: 'paid',
    });
    // Without a paid one, it is their latest.
    const other = await seedOrder(db.sql, { status: 'refunded', at: START });
    const last = await seedOrder(db.sql, { ...later, buyer: { userId: other.buyerUserId } });
    expect(await checkoutOrder(app, other.buyerUserId, 'horror')).toMatchObject({
      id: last.orderId,
      status: 'expired',
    });
  });

  it('is found by its buyer without reading everybody else’s', async () => {
    const { buyerUserId } = await seedOrder(db.sql, { at: START });
    await db.sql.begin(async (tx) => {
      // The other buyers need no account here.
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        INSERT INTO orders (buyer_user_id, game_id, status, list_price_cents, price_cents, snapshot)
        SELECT uuidv7(), (SELECT id FROM games WHERE slug = 'horror'), 'expired', ${LIST.toString()},
          ${LIST.toString()}, '{}'
        FROM generate_series(1, 5000)
      `;
    });
    await db.sql`ANALYZE orders`;
    // As the checkout, a payment, the library, support and the referral checks ask. The unique index
    // does not help them: it has only the orders that stand.
    const lines = await app`EXPLAIN SELECT id FROM orders WHERE buyer_user_id = ${buyerUserId}`;
    expect(lines.map((line) => line['QUERY PLAN']).join('\n')).toContain('orders_of_buyer');
  });
});
