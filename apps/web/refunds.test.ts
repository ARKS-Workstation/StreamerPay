import { randomUUID } from 'node:crypto';

import { createRateLimiter, createSessionStore, libraryOf, migrate, syncPayment } from '@sp/db';
import { seedOrder, type SeededOrder } from '@sp/db/fixtures';
import {
  createLogger,
  generateKeyEntry,
  parseKeyring,
  rateLimitHash,
  readSessionCookie,
} from '@sp/domain';
import { StripeStandIn } from '@sp/integrations/fixtures';
import { checkoutExpiry, stripeClient } from '@sp/integrations/stripe';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { startMessageQueue, type MessageQueue } from './lib/message-queue';
import {
  askRoute,
  confirmRoute,
  refundLine,
  refundStandings,
  refundView,
  tellRoute,
  type RefundDeps,
} from './lib/refunds';

const ORIGIN = 'https://streamerpay.example';
const PAID = new Date('2027-05-01T18:00:00.000Z');
const HOUR = 3_600_000;
const after = (hours: number) => new Date(PAID.getTime() + hours * HOUR);
const STOCKHOLM = { locale: 'en-US', timeZone: 'Europe/Stockholm' };

/** What the library asks about a refund, on a real database and job queue, as the app role. */
describe('refunds in the library (plan 6.6, design 7.2 Refund flow)', () => {
  const db = useTestDatabase();
  const ipHash = parseKeyring(generateKeyEntry(2), { min: 32, max: 64 }, 'IP_HASH_KEYS');
  let now = after(24);
  const standIn = new StripeStandIn({ clock: () => now });
  let app: postgres.Sql;
  let queue: MessageQueue;
  let logged: string[];
  let zone: string | null = 'Europe/Stockholm';

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    queue = await startMessageQueue(app, () => undefined);
    await standIn.listen();
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await standIn.close();
    await queue.stop();
    await app.end({ timeout: 5 });
  });
  beforeEach(async () => {
    now = after(24);
    zone = 'Europe/Stockholm';
    logged = [];
    standIn.recover();
    await db.sql`DELETE FROM rate_limit_hits`;
  });

  const deps = (): RefundDeps => ({
    sql: app,
    sessions: createSessionStore(app, { clock: () => now }),
    limiter: createRateLimiter(app, (scope, value) => rateLimitHash(ipHash, scope, value)),
    queue: () => Promise.resolve(queue),
    stripe: stripeClient(standIn.settings),
    clientIp: () => '203.0.113.9',
    clock: () => now,
    logger: createLogger({ level: 'info' }, { write: (line: string) => void logged.push(line) }),
    dates: () => Promise.resolve(STOCKHOLM),
    timeZone: () => Promise.resolve(zone),
  });

  interface Buyer extends SeededOrder {
    cookie: string;
  }
  /** Somebody who paid through the stand-in, and is signed in. */
  const bought = async (game = 'horror'): Promise<Buyer> => {
    const clock = now;
    now = PAID;
    const order = await seedOrder(db.sql, { game, status: 'created', at: PAID });
    const page = await stripeClient(standIn.settings).createCheckout({
      ...{ orderId: order.orderId, attempt: 1, productName: 'A game' },
      ...{ priceCents: order.snapshot.priceCents, taxBehavior: 'exclusive' as const },
      ...{ email: 'buyer@example.test', expiresAt: checkoutExpiry(now) },
      ...{ successUrl: `${ORIGIN}/thanks`, cancelUrl: `${ORIGIN}/back` },
    });
    await app`
      UPDATE orders SET stripe_checkout_session_id = ${page.id} WHERE id = ${order.orderId}
    `;
    standIn.pay(page.id, { taxCents: 240 });
    const { sql, stripe } = deps();
    if (!stripe) throw new Error('no stand-in');
    await syncPayment({ sql, stripe, queue, clock: () => now }, { checkoutId: page.id }, 'paid');
    now = clock;
    const { token } = await deps().sessions.signIn({
      userId: order.buyerUserId,
      method: 'email_code',
    });
    return { ...order, cookie: `__Host-sp_session=${token}` };
  };
  type Route = ReturnType<typeof askRoute>;
  const post = async (route: Route, body: unknown, cookie = '') => {
    const response = await route(
      new Request(`${ORIGIN}/library/refunds`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const ask = ({ orderId, cookie }: Buyer) => post(askRoute(deps), { order: orderId }, cookie);
  const confirm = ({ orderId, cookie }: Buyer) =>
    post(confirmRoute(deps), { order: orderId }, cookie);
  const tell = ({ orderId, cookie }: Buyer, over: object = {}) => {
    const words = { path: 'not_working', message: 'It won’t start.', details: true };
    return post(tellRoute(deps), { order: orderId, ...words, ...over }, cookie);
  };
  const refundsOf = ({ orderId }: Buyer) => db.sql`
    SELECT path, status, stripe_refund_id AS stripe FROM refunds WHERE order_id = ${orderId}
  `;
  const statusOf = async ({ orderId }: Buyer) =>
    (await db.sql`SELECT status FROM orders WHERE id = ${orderId}`)[0]?.status;
  const activate = async ({ entitlementId, orderId }: Buyer, name: string) => {
    const [licence] = await db.sql`SELECT id FROM entitlements WHERE order_id = ${orderId}`;
    expect(entitlementId).toBeNull();
    const installId = randomUUID();
    await db.sql`
      INSERT INTO devices (entitlement_id, user_id, game_id, install_id, platform, device_name,
                           first_seen, last_seen)
      SELECT id, user_id, game_id, ${installId}, 'windows', ${name}, ${PAID}, ${PAID}
      FROM entitlements WHERE id = ${String(licence?.id)}
    `;
    await db.sql`
      INSERT INTO licence_tokens (jti, kid, entitlement_id, install_id, issued_at, expires_at)
      VALUES (${randomUUID()}, 'k', ${String(licence?.id)}, ${installId}, ${PAID},
              ${after(30 * 24)})
    `;
  };

  it('answers, takes a yes, and sends the money back at once', async () => {
    const buyer = await bought();
    expect(await ask(buyer)).toEqual({
      status: 200,
      body: { answer: 'refund', withdrawal: false, amount: '$32.39', keepsGame: false },
    });
    expect(await statusOf(buyer)).toBe('paid');
    now = after(25);
    expect(await confirm(buyer)).toEqual({
      status: 200,
      body: { answer: 'approved', keepsGame: false },
    });
    // Stripe has it already, and its buyer gets the email that confirms it.
    expect(await refundsOf(buyer)).toEqual([
      { path: 'self_serve', status: 'succeeded', stripe: expect.stringMatching(/^re_/) as string },
    ]);
    expect(await statusOf(buyer)).toBe('refunded');
    const mails = await db.sql`
      SELECT template_id FROM messages WHERE order_id = ${buyer.orderId} ORDER BY created_at, id
    `;
    expect(mails.map((mail) => String(mail.template_id))).toEqual(['receipt', 'refund']);
    expect(await confirm(buyer)).toEqual({ status: 200, body: { answer: 'refunded' } });
    const names = logged.join();
    expect(names).toContain('"step":"confirm","outcome":"approved"');
    for (const secret of [buyer.orderId, buyer.buyerUserId, readSessionCookie(buyer.cookie)]) {
      expect(names).not.toContain(secret);
    }
  });

  it('says yes when Stripe gives no answer: it is decided, and the worker sends it', async () => {
    const buyer = await bought();
    await ask(buyer);
    standIn.fail(500, /refunds/, { times: 5 });
    expect(await confirm(buyer)).toMatchObject({ body: { answer: 'approved' } });
    expect(await refundsOf(buyer)).toEqual([
      { path: 'self_serve', status: 'pending', stripe: null },
    ]);
    // It is gone from the library, which says so before the money has moved.
    const [game] = await libraryOf(app, buyer.buyerUserId);
    expect(game).toMatchObject({ state: 'refunded', endedAt: now });
  });

  it('asks for the devices by name, and says until when in the reader’s own time', async () => {
    now = after(25);
    const buyer = await bought();
    await activate(buyer, 'Office PC');
    expect(await ask(buyer)).toEqual({
      status: 200,
      body: { answer: 'sync', devices: ['Office PC'], until: 'May 4, 2027, 9:00 PM' },
    });
    // Confirming what was never offered changes nothing.
    expect(await confirm(buyer)).toMatchObject({ body: { answer: 'sync' } });
    expect(await statusOf(buyer)).toBe('paid');
  });

  it('declines in the terms of the order, and takes what they write to a person', async () => {
    now = after(15 * 24);
    const buyer = await bought();
    expect(await ask(buyer)).toEqual({
      status: 200,
      body: { answer: 'decline', why: 'too_late', windowDays: 14, maxPlay: '2 hours' },
    });
    const message = '  It won’t start.\r\nNot\u0000 on my laptop either. ';
    expect(await tell(buyer, { message })).toEqual({
      status: 200,
      body: { answer: 'in_review', path: 'not_working', days: 3 },
    });
    const [item] = await db.sql`
      SELECT evidence FROM founder_queue_items WHERE evidence->>'order_id' = ${buyer.orderId}
    `;
    expect(item?.evidence).toMatchObject({
      ...{ path: 'not_working', message: 'It won’t start.\nNot on my laptop either.' },
      with_details: true,
    });
    expect(logged.join()).not.toContain('laptop');

    const quiet = await bought('cozy');
    await tell(quiet, { path: 'legal_rights', details: false });
    const [other] = await db.sql`
      SELECT evidence FROM founder_queue_items WHERE evidence->>'order_id' = ${quiet.orderId}
    `;
    expect(other?.evidence).toMatchObject({ path: 'legal_rights', with_details: false });
  });

  it('counts days in no zone when the browser never named one', async () => {
    // Midnight in Stockholm has ended the 14th day after the payment; elsewhere it still runs.
    now = new Date('2027-05-15T22:30:00.000Z');
    const buyer = await bought();
    await db.sql`UPDATE orders SET tax_country = 'SE' WHERE id = ${buyer.orderId}`;
    expect(await ask(buyer)).toMatchObject({ body: { answer: 'decline' } });
    zone = null;
    expect(await ask(buyer)).toMatchObject({ body: { answer: 'refund', withdrawal: true } });
  });

  it('answers nobody but the buyer', async () => {
    const buyer = await bought();
    const stranger = await bought();
    const theirs = { ...buyer, cookie: stranger.cookie };
    for (const act of [ask, confirm, tell]) {
      expect(await act(theirs)).toEqual({ status: 200, body: { answer: 'no_order' } });
      expect(await act({ ...buyer, cookie: '' })).toMatchObject({
        ...{ status: 401, body: { error: { code: 'signed_out' } } },
      });
    }
    expect(await refundsOf(buyer)).toEqual([]);
  });

  it('refuses what no page of ours sends', async () => {
    const buyer = await bought();
    const { orderId: order, cookie } = buyer;
    for (const body of ['', '{', '[]', '{}', '{"order":"x"}', { order: 1 }]) {
      expect((await post(askRoute(deps), body, cookie)).status, String(body)).toBe(400);
    }
    const words = { order, path: 'not_working', message: 'x', details: true };
    for (const wrong of [
      { path: 'no_playtime' },
      { path: 'unclear_playtime' },
      { path: undefined },
      { message: '' },
      { message: ' \n\u0000 ' },
      { message: 'x'.repeat(5_001) },
      { details: 'on' },
    ]) {
      const { status } = await post(tellRoute(deps), { ...words, ...wrong }, cookie);
      expect(status, JSON.stringify(wrong).slice(0, 40)).toBe(400);
    }
    expect(
      (await post(tellRoute(deps), { ...words, message: 'x'.repeat(5_000) }, cookie)).status,
    ).toBe(200);
  });

  it('holds an account to thirty tries an hour, and says how long to wait', async () => {
    const buyer = await bought();
    for (let i = 0; i < 30; i += 1) expect((await ask(buyer)).status).toBe(200);
    expect(await ask(buyer)).toMatchObject({
      status: 429,
      body: { error: { message: 'Too many tries. Wait 60 minutes, then try again.' } },
    });
  }, 30_000);

  it('says in the library what a refund takes, only for what was paid for', async () => {
    const buyer = await bought();
    const lines = async () => {
      const games = await libraryOf(app, buyer.buyerUserId);
      const standings = await refundStandings(app, buyer.buyerUserId, games, zone, now);
      return [...standings.values()].map((standing) => refundLine(standing, STOCKHOLM));
    };
    expect(await lines()).toEqual([
      'Full refund until May 15, 2027, 8:00 PM if you’ve played for less than 2 hours.',
    ]);
    await ask(buyer);
    expect(await lines()).toEqual([
      'You asked for a refund on May 2, 2027. You can go on with it until May 9, 2027, 8:00 PM.',
    ]);
    // A copy that we paused or ended was paid for all the same.
    for (const status of ['suspended', 'revoked']) {
      await db.sql`
        UPDATE entitlements SET status = ${status}, revoked_at = ${status === 'revoked' ? now : null}
        WHERE order_id = ${buyer.orderId}
      `;
      expect(await lines(), status).toHaveLength(1);
    }
    await tell(buyer);
    expect(await lines()).toEqual([
      'Refund requested on May 2, 2027. We’ll email you when it’s decided, usually within 3 days.',
    ]);
    await db.sql`UPDATE orders SET status = 'disputed' WHERE id = ${buyer.orderId}`;
    expect(await lines()).toEqual([]);

    // A streamer's free copy cost nothing.
    const [streamer] = await db.sql<{ id: string }[]>`
      WITH person AS (
        INSERT INTO users (email, email_normalized) VALUES ('free@copy.test', 'free@copy.test')
        RETURNING id
      )
      INSERT INTO entitlements (user_id, game_id, kind)
      SELECT person.id, games.id, 'creator' FROM person, games WHERE slug = 'szr'
      RETURNING user_id AS id
    `;
    const games = await libraryOf(app, streamer?.id ?? '');
    expect(games).toMatchObject([{ state: 'ready', order: null }]);
    expect(await refundStandings(app, streamer?.id ?? '', games, zone, now)).toEqual(new Map());
  });
});

describe('the words about a refund', () => {
  const at = new Date('2027-05-01T18:00:00.000Z');
  it('cover every answer there is', () => {
    for (const path of ['no_playtime', 'unclear_playtime', 'legal_rights'] as const) {
      const view = { answer: 'in_review', path, days: 3 };
      expect(refundView({ answer: 'in_review', path }, STOCKHOLM)).toEqual(view);
    }
    for (const answer of ['refunded', 'disputed', 'no_order'] as const) {
      expect(refundView({ answer }, STOCKHOLM)).toEqual({ answer });
    }
    const sentBack = { answer: 'sent_back', emailed: false } as const;
    expect(refundView(sentBack, STOCKHOLM)).toEqual(sentBack);
    const why = { windowDays: 14, maxPlayMinutes: 120 };
    const line = (standing: Parameters<typeof refundLine>[0]) => refundLine(standing, STOCKHOLM);
    expect(line({ stands: 'withdraw' })).toBe(
      'You can withdraw from this order and get all of your money back.',
    );
    expect(line({ stands: 'with_us', askedAt: at, path: 'no_playtime' })).toBe(
      'We still can’t see your playtime, so a person will look at your refund request. We’ll email you when it’s decided.',
    );
    // They have played, and we have seen it: only not all of it.
    expect(line({ stands: 'with_us', askedAt: at, path: 'unclear_playtime' })).toBe(
      'We couldn’t count all of your playtime, so a person will look at your refund request. We’ll email you when it’s decided.',
    );
    expect(line({ stands: 'sent_back', emailed: true })).toBe(
      'Your bank sent the refund back to us. We’ve emailed you to ask how else we can pay you.',
    );
    // A card network had called the card stolen, so nobody was asked.
    expect(line({ stands: 'sent_back', emailed: false })).toBe(
      'Your bank sent the refund back to us. If it was your own card, write to us, and we’ll find another way to pay you.',
    );
    expect(line({ stands: 'over', why: 'too_late', ...why })).toBe(
      'The 14 days for a refund are over. If the game doesn’t work, you can still ask.',
    );
    expect(line({ stands: 'over', why: 'played_too_long', ...why })).toBe(
      'You’ve played for 2 hours or more. If the game doesn’t work, you can still ask.',
    );
    expect(line({ stands: 'over', why: 'part_refunded', ...why })).toBe(
      'Part of this order was refunded. If the game doesn’t work, you can still ask.',
    );
  });
});
