import { randomUUID } from 'node:crypto';

import { REFUND_REVIEW_DAYS } from '@sp/config';
import { generateKeyEntry, parseKeyring } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { issueConsoleInvite } from './console';
import { DecisionRefused } from './decision-refused';
import { seedOrder, seedStreamer, type OrderToSeed } from './fixtures';
import {
  applyQueueRules,
  decideQueueItem,
  getQueueItem,
  liveEvidence,
  openQueueItem,
} from './founder-queue';
import { followOrder } from './order-state';
import {
  askForRefund,
  confirmRefund,
  followRequests,
  refundStanding,
  requestReview,
} from './refund-requests';
import { refundByItself } from './refunds';
import { atOnce, useMigratedDatabase } from './test-helpers';

/** Asking for a refund (plan 6.6, Refund Policy 3 to 8) on a real database, as the app role. */

const PAID = new Date('2027-05-01T18:00:00.000Z');
const HOUR = 3_600_000;
const after = (hours: number) => new Date(PAID.getTime() + hours * HOUR);

describe('asking for a refund', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  let founderId = '';

  beforeAll(async () => {
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    const owner = { email: 'refunds.owner@example.test', now: PAID };
    founderId = (await issueConsoleInvite(db.sql, owner)).userId;
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  interface Bought {
    userId: string;
    orderId: string;
    licenceId: string;
  }
  const bought = async (wanted: OrderToSeed = {}): Promise<Bought> => {
    const order = await seedOrder(db.sql, { at: PAID, taxCents: 240n, ...wanted });
    return {
      userId: order.buyerUserId,
      orderId: order.orderId,
      licenceId: order.entitlementId ?? '',
    };
  };
  /** The game was activated on a computer, last online at `seen`, and played for `minutes`. */
  const played = async (
    { licenceId }: Bought,
    minutes: number | null,
    { seen = after(1), from = after(1), name = 'Office PC' } = {},
  ): Promise<string> => {
    const installId = randomUUID();
    await db.sql`
      INSERT INTO devices (entitlement_id, user_id, game_id, install_id, platform, device_name,
                           first_seen, last_seen)
      SELECT id, user_id, game_id, ${installId}, 'windows', ${name}, ${PAID}, ${seen}
      FROM entitlements WHERE id = ${licenceId}
    `;
    await db.sql`
      INSERT INTO licence_tokens (jti, kid, entitlement_id, install_id, issued_at, expires_at)
      VALUES (${randomUUID()}, 'k', ${licenceId}, ${installId}, ${PAID}, ${after(30 * 24)})
    `;
    if (minutes !== null) await plays(licenceId, installId, minutes, from);
    return installId;
  };
  const plays = (licenceId: string, installId: string, minutes: number, from: Date) => {
    const start = Math.floor(from.getTime() / 60_000);
    return db.sql`
      INSERT INTO play_sessions (session_id, entitlement_id, install_id, version, platform, covered,
                                 started_at, ended_at)
      VALUES (${randomUUID()}, ${licenceId}, ${installId}, '1.0.0', 'windows',
              ${`{[${start},${start + minutes})}`}::int4multirange, ${from},
              ${new Date(from.getTime() + minutes * 60_000)})
    `;
  };
  const online = (installId: string, at: Date) =>
    db.sql`UPDATE devices SET last_seen = ${at} WHERE install_id = ${installId}`;

  const asking = ({ userId, orderId }: Bought) => ({ userId, orderId, timeZone: null });
  const ask = (order: Bought, now: Date) => askForRefund(app, asking(order), now);
  const confirm = (order: Bought, now: Date) => confirmRefund(app, asking(order), now);
  const stands = (order: Bought, now: Date) => refundStanding(app, asking(order), now);
  const rows = ({ orderId }: Bought) => db.sql`
    SELECT id, path, status, reason, amount_cents AS amount, tax_cents AS tax, created_at AS asked
    FROM refunds WHERE order_id = ${orderId} ORDER BY created_at, id
  `;
  const items = async (order: Bought) => {
    const ids = (await rows(order)).map(({ id }) => `refund:${String(id)}`);
    return db.sql`
      SELECT id, status, evidence, default_at FROM founder_queue_items
      WHERE kind = 'review_refund' AND subject = ANY (${ids}::text[])
    `;
  };
  const licence = async ({ licenceId }: Bought) => {
    const [row] = await db.sql`SELECT status FROM entitlements WHERE id = ${licenceId}`;
    return String(row?.status);
  };

  it('gives all of it back at once to whoever never activated the game', async () => {
    const order = await bought();
    const now = after(24);
    const open = { stands: 'open', until: after(14 * 24), maxPlayMinutes: 120 };
    expect(await stands(order, now)).toEqual(open);
    // Looking asks for nothing.
    expect(await rows(order)).toEqual([]);
    expect(await ask(order, now)).toEqual({
      answer: 'refund',
      reason: 'never_activated',
      cents: 3239n,
      keepsGame: false,
    });
    // The day they ask is the one that counts, so it is kept. The game is theirs until they confirm.
    expect(await rows(order)).toMatchObject([
      { path: 'self_serve', status: 'requested', amount: '3239', tax: '240', asked: now },
    ]);
    expect(await licence(order)).toBe('active');
    expect(await stands(order, after(25))).toEqual({
      stands: 'with_buyer',
      askedAt: now,
      until: after(24 + 7 * 24),
    });

    expect(await confirm(order, after(25))).toMatchObject({
      answer: 'approved',
      cents: 3239n,
      keepsGame: false,
      paymentIntentId: expect.stringMatching(/^pi_/) as string,
    });
    expect(await rows(order)).toMatchObject([
      { path: 'self_serve', status: 'pending', reason: 'never_activated', asked: now },
    ]);
    expect(await licence(order)).toBe('revoked');
    const [after_] = await db.sql`
      SELECT unsettled_since FROM orders WHERE id = ${order.orderId}
    `;
    expect(after_?.unsettled_since).toEqual(after(25));
    // It is given once.
    expect(await confirm(order, after(26))).toEqual({ answer: 'refunded' });
    expect(await ask(order, after(26))).toEqual({ answer: 'refunded' });
    expect(await stands(order, after(26))).toBeNull();
    expect(await rows(order)).toHaveLength(1);
  });

  it('says that a streamer who bought their own game keeps the free copy', async () => {
    const order = await bought();
    await db.sql`
      INSERT INTO entitlements (user_id, game_id, kind)
      SELECT user_id, game_id, 'creator' FROM entitlements WHERE id = ${order.licenceId}
    `;
    expect(await ask(order, after(1))).toMatchObject({ answer: 'refund', keepsGame: true });
    expect(await confirm(order, after(1))).toMatchObject({ answer: 'approved', keepsGame: true });
  });

  it('AT-31 gives it back after 119 minutes of play, and not after 120', async () => {
    const order = await bought();
    const device = await played(order, 119);
    const now = after(20);
    await online(device, now);
    expect(await ask(order, now)).toMatchObject({ answer: 'refund', reason: 'little_played' });

    const other = await bought();
    await online(await played(other, 120), now);
    const why = { why: 'played_too_long', windowDays: 14, maxPlayMinutes: 120 };
    expect(await ask(other, now)).toEqual({ answer: 'decline', ...why });
    expect(await stands(other, now)).toEqual({ stands: 'over', ...why });
    expect(await confirm(other, now)).toMatchObject({ answer: 'decline' });
    expect(await rows(other)).toEqual([]);
    expect(await licence(other)).toBe('active');
  });

  it('AT-31 asks whoever sent no playtime to go online, and after 48 hours a person looks', async () => {
    const order = await bought();
    const device = await played(order, null, { name: 'Laptop' });
    const now = after(30);
    expect(await ask(order, now)).toEqual({
      answer: 'sync',
      devices: ['Laptop'],
      reviewAt: new Date(now.getTime() + 48 * HOUR),
    });
    // Confirming gives nothing: the rules are asked again.
    expect(await confirm(order, after(31))).toMatchObject({ answer: 'sync' });
    await followRequests(app, after(30 + 47));
    expect(await items(order)).toEqual([]);
    await followRequests(app, after(30 + 48));
    expect(await rows(order)).toMatchObject([{ path: 'review', status: 'requested', asked: now }]);
    const [item, ...more] = await items(order);
    expect(more).toEqual([]);
    expect(item).toMatchObject({
      status: 'open',
      evidence: {
        path: 'no_playtime',
        game: 'Horror game',
        amount_cents: 3239,
        minutes_played: null,
        earlier_refunds: 0,
        flagged: false,
        message: null,
        attached: [],
      },
      // Three days from when a person got it (Refund Policy 8.4).
      default_at: after(30 + 48 + REFUND_REVIEW_DAYS * 24),
    });
    // Once, and the buyer hears where it is.
    await followRequests(app, after(30 + 49));
    expect(await items(order)).toHaveLength(1);
    await online(device, after(80));
    const path = 'no_playtime';
    expect(await ask(order, after(80))).toEqual({ answer: 'in_review', path });
    expect(await stands(order, after(80))).toEqual({ stands: 'with_us', askedAt: now, path });
  });

  it('goes on once the device was online, by the day they first asked', async () => {
    const order = await bought();
    // On the last day, with a computer that had not been online for longer than a day.
    const device = await played(order, 30);
    const first = after(14 * 24 - 2);
    expect(await ask(order, first)).toMatchObject({ answer: 'sync', devices: ['Office PC'] });
    // They play for an hour more, which does not count, and ask again the day after the window.
    const later = after(14 * 24 + 10);
    await plays(order.licenceId, device, 60, after(14 * 24));
    await online(device, later);
    expect(await ask(order, later)).toMatchObject({ answer: 'refund', reason: 'little_played' });
    expect(await confirm(order, later)).toMatchObject({ answer: 'approved' });
    expect(await rows(order)).toMatchObject([{ status: 'pending', asked: first }]);
  });

  it('ends with two more hours of play, and after a week without a word', async () => {
    const order = await bought();
    const device = await played(order, 30, { seen: after(2) });
    await ask(order, after(48));
    await plays(order.licenceId, device, 121, after(49));
    await online(device, after(52));
    expect(await ask(order, after(52))).toMatchObject({ answer: 'decline' });
    expect(await rows(order)).toMatchObject([{ status: 'canceled' }]);

    const patient = await bought();
    await ask(patient, after(1));
    await followRequests(app, after(7 * 24));
    expect(await rows(patient)).toMatchObject([{ status: 'requested' }]);
    await followRequests(app, after(7 * 24 + 1));
    expect(await rows(patient)).toMatchObject([{ status: 'canceled' }]);
    // They can ask again, and the new day counts.
    const again = after(10 * 24);
    expect(await ask(patient, again)).toMatchObject({ answer: 'refund' });
    expect(await rows(patient)).toMatchObject([
      { status: 'canceled' },
      { status: 'requested', asked: again },
    ]);
  });

  it('leaves a request alone that the job finds and its buyer has yet to confirm', async () => {
    const order = await bought();
    await ask(order, after(1));
    await followRequests(app, after(60));
    expect(await rows(order)).toMatchObject([{ path: 'self_serve', status: 'requested' }]);
    expect(await items(order)).toEqual([]);
    // One whose buyer played on ends, and no new one is made in their name.
    const player = await bought();
    const device = await played(player, null);
    await ask(player, after(1));
    await plays(player.licenceId, device, 121, after(2));
    await online(device, after(60));
    await followRequests(app, after(60));
    expect(await rows(player)).toMatchObject([{ status: 'canceled' }]);
  });

  it('lets a buyer in the EU withdraw who never started the download, however late in the day', async () => {
    const withdrawal = { consentedAt: PAID, version: '1.0' };
    const order = await bought({ withdrawal });
    await db.sql`UPDATE orders SET tax_country = 'SE' WHERE id = ${order.orderId}`;
    // Past our window of 14 times 24 hours, and still the 14th day in their own zone.
    const now = after(14 * 24 + 3);
    const theirs = { ...asking(order), timeZone: 'Europe/Stockholm' };
    expect(await refundStanding(app, theirs, now)).toEqual({ stands: 'withdraw' });
    const said = await askForRefund(app, theirs, now);
    expect(said).toMatchObject({ answer: 'refund', reason: 'withdrawal' });
  });

  describe('with a person', () => {
    const WORDS = 'It crashes on the loading screen.\nI tried two computers.';
    const review = (
      order: Bought,
      now: Date,
      path: 'not_working' | 'legal_rights' = 'not_working',
    ) => requestReview(app, { ...order, path, message: WORDS, withDetails: true }, now);
    const itemOf = async (order: Bought) => String((await items(order))[0]?.id);

    it('can be asked at any time, and says what the buyer wrote', async () => {
      const order = await bought();
      const now = after(200 * 24);
      await online(await played(order, 300), now);
      expect(await ask(order, now)).toMatchObject({ answer: 'decline' });
      expect(await review(order, now)).toEqual({ answer: 'in_review', path: 'not_working' });
      expect(await items(order)).toMatchObject([
        {
          evidence: {
            ...{ path: 'not_working', message: WORDS, minutes_played: 300 },
            ...{ with_details: true, attached: [] },
          },
        },
      ]);
      // Sent twice, it is one request.
      expect(await review(order, now, 'legal_rights')).toMatchObject({ path: 'not_working' });
      expect(await ask(order, now)).toEqual({ answer: 'in_review', path: 'not_working' });
      expect(await rows(order)).toHaveLength(1);
      expect(await licence(order)).toBe('active');
    });

    it('shows a founder the crash logs only when the buyer attached them', async () => {
      const read = async (order: Bought) => {
        const item = await getQueueItem(app, await itemOf(order));
        const asked: string[] = [];
        const crashLogs = {
          readEnd: async (key: string) => {
            asked.push(key);
            return 'EXCEPTION_ACCESS_VIOLATION';
          },
        };
        const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
        const sections = item ? await liveEvidence({ sql: app, sealing, crashLogs }, item) : [];
        return { asked, shown: JSON.stringify(sections), headings: sections.map((s) => s.heading) };
      };
      const crashed = async (order: Bought, at: Date) => {
        const installId = await played(order, 30, { name: 'Office PC' });
        await db.sql`
          INSERT INTO crash_reports (game_id, install_id, platform, version, signature_hash,
                                     log_object_key, occurred_at, created_at)
          SELECT game_id, ${installId}, 'windows', '1.0.0', ${'a'.repeat(64)},
                 'horror/0193.log', ${at}, ${at}
          FROM entitlements WHERE id = ${order.licenceId}
        `;
      };
      const open = await bought();
      await crashed(open, after(3));
      await review(open, after(5));
      expect(await read(open)).toMatchObject({
        asked: ['horror/0193.log'],
        headings: ['System details', 'Crash log 1 of 1'],
        shown: expect.stringMatching(/Office PC.*EXCEPTION_ACCESS_VIOLATION/) as string,
      });

      const quiet = await bought();
      await crashed(quiet, after(3));
      const words = { path: 'not_working', message: 'It stops.', withDetails: false } as const;
      await requestReview(app, { ...quiet, ...words }, after(5));
      const seen = await read(quiet);
      expect(seen).toMatchObject({
        asked: [],
        headings: ['Activation', 'Crash logs and system details'],
      });
      expect(seen.shown).toContain('The buyer chose not to attach them.');
      expect(seen.shown).not.toContain('Office PC');

      // One that our own rules sent has no box, and names nothing either.
      const ours = await bought();
      await played(ours, null);
      await ask(ours, after(30));
      await followRequests(app, after(79));
      expect(await read(ours)).toMatchObject({ asked: [], headings: ['Activation'] });
    });

    it('knows how long a game was played whose sessions are deleted by now', async () => {
      const order = await bought();
      await db.sql`UPDATE entitlements SET earlier_minutes = 640 WHERE id = ${order.licenceId}`;
      await review(order, after(500 * 24), 'legal_rights');
      expect(await items(order)).toMatchObject([{ evidence: { minutes_played: 640 } }]);
    });

    it('takes the place of a change of mind that waited', async () => {
      const order = await bought();
      await played(order, null);
      await ask(order, after(24));
      await review(order, after(26));
      expect(await rows(order)).toMatchObject([{ path: 'review', asked: after(24) }]);
    });

    it('a founder approves: the money is decided, and the game leaves the library', async () => {
      const order = await bought();
      await review(order, after(500));
      const decision = { founderId, decision: 'approve', now: after(510) };
      await decideQueueItem(app, await itemOf(order), decision);
      expect(await rows(order)).toMatchObject([
        { path: 'review', status: 'pending', amount: '3239' },
      ]);
      expect(await licence(order)).toBe('revoked');
      const [audit] = await db.sql`
        SELECT after FROM audit_log WHERE action = 'founder_queue.decide'
          AND entity = ${`founder_queue_item:${await itemOf(order)}`}
      `;
      expect(audit?.after).toMatchObject({ decision: 'approve', refunded_cents: 3239 });
    });

    it('a founder declines, and the reason is kept for the buyer', async () => {
      const order = await bought();
      await review(order, after(500));
      const reason = 'Your logs show 31 hours of play without a crash.';
      const id = await itemOf(order);
      await decideQueueItem(app, id, { founderId, decision: 'decline', reason, now: after(510) });
      expect(await rows(order)).toMatchObject([{ status: 'declined', reason }]);
      expect(await licence(order)).toBe('active');
      // They can come back with more, and that is another request.
      expect(await review(order, after(600), 'legal_rights')).toEqual({
        answer: 'in_review',
        path: 'legal_rights',
      });
      expect(await rows(order)).toHaveLength(2);
    });

    it('is approved by itself after three days without an answer', async () => {
      const order = await bought();
      await review(order, after(500));
      const due = after(500 + REFUND_REVIEW_DAYS * 24);
      await applyQueueRules(app, new Date(due.getTime() - 1));
      expect(await rows(order)).toMatchObject([{ status: 'requested' }]);
      await applyQueueRules(app, due);
      expect(await rows(order)).toMatchObject([{ path: 'auto_approved', status: 'pending' }]);
      expect(await licence(order)).toBe('revoked');
    });

    it('also of a buyer who had paid twice once, which went back without their asking', async () => {
      const earlier = await bought({ status: 'refunded' });
      await db.sql`
        UPDATE refunds SET path = 'automatic', reason = 'paid_twice' WHERE order_id = ${earlier.orderId}
      `;
      const order = await bought({ buyer: { userId: earlier.userId }, game: 'cozy' });
      await review(order, after(500));
      expect(await items(order)).toMatchObject([
        { default_at: expect.any(Date), evidence: { earlier_refunds: 0 } },
      ]);
      await applyQueueRules(app, after(500 + REFUND_REVIEW_DAYS * 24));
      expect(await rows(order)).toMatchObject([{ path: 'auto_approved', status: 'pending' }]);
    });

    it('waits for a founder when the buyer had a refund before, or the order is flagged', async () => {
      const earlier = await bought({ status: 'refunded' });
      const buyer = { userId: earlier.userId };
      const second = await bought({ buyer, game: 'cozy' });
      await review(second, after(500));
      expect(await items(second)).toMatchObject([
        { default_at: null, evidence: { earlier_refunds: 1 } },
      ]);

      const flagged = await bought();
      await openQueueItem(app, {
        kind: 'fraud_flag',
        subject: `order:${flagged.orderId}`,
        evidence: { summary: 'Typed codes far from the live window', facts: [] },
        now: PAID,
      });
      await review(flagged, after(500));
      expect(await items(flagged)).toMatchObject([
        { default_at: null, evidence: { flagged: true } },
      ]);

      const warned = await bought();
      await db.sql`UPDATE orders SET fraud_warned_at = ${PAID} WHERE id = ${warned.orderId}`;
      await review(warned, after(500));
      expect(await items(warned)).toMatchObject([{ default_at: null }]);

      // A founder has taken the sale back as fraud (M2.24).
      const { code } = await seedStreamer(db.sql, `flags_${randomUUID().slice(0, 6)}`);
      const taken = await bought({ code, attribution: 'fraud' });
      await review(taken, after(500));
      expect(await items(taken)).toMatchObject([{ default_at: null, evidence: { flagged: true } }]);
    });

    it('closes a request whose money came back some other way, and sends nothing twice', async () => {
      const order = await bought();
      await review(order, after(500));
      // Somebody gave the money back in Stripe's own dashboard.
      await db.sql`
        INSERT INTO refunds (order_id, stripe_refund_id, amount_cents, tax_cents, path, status)
        VALUES (${order.orderId}, ${`re_${randomUUID()}`}, 3239, 240, 'external', 'succeeded')
      `;
      expect(await ask(order, after(510))).toEqual({ answer: 'refunded' });
      const id = await itemOf(order);
      const no = { founderId, decision: 'decline', reason: 'Refunded at Stripe.', now: after(510) };
      await expect(decideQueueItem(app, id, no)).rejects.toThrow(DecisionRefused);
      await decideQueueItem(app, id, { founderId, decision: 'approve', now: after(511) });
      expect((await rows(order)).map(({ status }) => status).sort()).toEqual([
        'canceled',
        'succeeded',
      ]);

      // A card network called the card stolen, and we gave all of it back without being asked.
      const warned = await bought();
      await review(warned, after(500));
      const left = { leftCents: 3239n, leftTaxCents: 240n };
      const payment = { orderId: warned.orderId, secondPaymentId: null };
      await app.begin((tx) =>
        refundByItself(tx, payment, { reason: 'fraud_warning', left, now: after(501) }),
      );
      // The rule closes this one at its deadline, whatever else is known of the buyer.
      await applyQueueRules(app, after(500 + REFUND_REVIEW_DAYS * 24));
      expect(await items(warned)).toMatchObject([{ status: 'defaulted' }]);
      expect(await rows(warned)).toMatchObject([{ path: 'automatic', status: 'pending' }]);
    });

    it('gives nothing back while the buyer’s bank has the money', async () => {
      const order = await bought();
      await review(order, after(500));
      await db.sql`UPDATE orders SET status = 'disputed' WHERE id = ${order.orderId}`;
      await applyQueueRules(app, after(500 + REFUND_REVIEW_DAYS * 24));
      expect(await items(order)).toMatchObject([{ status: 'open', default_at: null }]);
      const id = await itemOf(order);
      const yes = { founderId, decision: 'approve', now: after(600) };
      await expect(decideQueueItem(app, id, yes)).rejects.toThrow(/bank has this money/);
      expect(await rows(order)).toMatchObject([{ status: 'requested' }]);
      // The bank decided for them.
      await db.sql`UPDATE orders SET status = 'dispute_lost' WHERE id = ${order.orderId}`;
      await decideQueueItem(app, id, yes);
      expect(await rows(order)).toMatchObject([{ status: 'canceled' }]);
    });
  });

  it('answers for nobody else’s order, and for none that is gone or with the bank', async () => {
    const order = await bought();
    const stranger = await bought();
    const now = after(24);
    const theirs = { userId: stranger.userId, orderId: order.orderId, timeZone: null };
    expect(await askForRefund(app, theirs, now)).toEqual({ answer: 'no_order' });
    expect(await confirmRefund(app, theirs, now)).toEqual({ answer: 'no_order' });
    const mine = { path: 'legal_rights', message: 'Mine', withDetails: true } as const;
    expect(await requestReview(app, { ...theirs, ...mine }, now)).toEqual({ answer: 'no_order' });
    expect(await refundStanding(app, theirs, now)).toBeNull();
    for (const orderId of ['', 'x', randomUUID()]) {
      expect(await askForRefund(app, { ...theirs, orderId }, now)).toEqual({ answer: 'no_order' });
    }
    expect(await rows(order)).toEqual([]);

    for (const [status, answer] of [
      ['refunded', 'refunded'],
      ['dispute_lost', 'refunded'],
      ['disputed', 'disputed'],
      ['created', 'no_order'],
      ['expired', 'no_order'],
    ] as const) {
      const other = await bought({ status });
      expect(await ask(other, now), status).toEqual({ answer });
      const words = { path: 'not_working', message: 'x', withDetails: false } as const;
      expect(await requestReview(app, { ...other, ...words }, now)).toEqual({ answer });
      expect(await stands(other, now), status).toBeNull();
    }
  });

  it('waits for a founder while the bank has sent a refund back', async () => {
    const order = await bought();
    await ask(order, after(1));
    await confirm(order, after(1));
    // As `syncPayment` leaves it when the bank could not accept it.
    const [refund] = await db.sql<{ id: string }[]>`
      UPDATE refunds SET status = 'failed', stripe_refund_id = ${`re_${randomUUID()}`}
      WHERE order_id = ${order.orderId} RETURNING id
    `;
    await app.begin((tx) => followOrder(tx, order.orderId, after(24)));
    const { id } = await openQueueItem(app, {
      kind: 'failed_refund',
      subject: `refund:${refund?.id ?? ''}`,
      evidence: {
        ...{ order_id: order.orderId, game: 'Horror game', cause: 'asked', why: null },
        ...{ amount_cents: 3239, total_cents: 3239, failed_at: after(24).toISOString() },
      },
      now: after(24),
    });
    expect(await licence(order)).toBe('active');
    expect(await stands(order, after(25))).toEqual({ stands: 'sent_back', emailed: true });
    expect(await ask(order, after(25))).toEqual({ answer: 'sent_back', emailed: true });
    expect(await confirm(order, after(25))).toEqual({ answer: 'sent_back', emailed: true });
    // They agreed that nothing goes back, and may think again.
    const leave = { founderId, decision: 'leave', reason: 'They keep it.', now: after(26) };
    await decideQueueItem(app, id, leave);
    expect(await ask(order, after(27))).toMatchObject({ answer: 'refund' });
  });

  it('says so when nobody was emailed, since a card network had called the card stolen', async () => {
    const order = await bought();
    const [refund] = await db.sql<{ id: string }[]>`
      INSERT INTO refunds (order_id, amount_cents, path, reason, status, stripe_refund_id)
      SELECT id, total_cents, 'automatic', 'fraud_warning', 'failed', ${`re_${randomUUID()}`}
      FROM orders WHERE id = ${order.orderId} RETURNING id
    `;
    await openQueueItem(app, {
      kind: 'failed_refund',
      subject: `refund:${refund?.id ?? ''}`,
      evidence: {
        ...{ order_id: order.orderId, game: 'Horror game', cause: 'fraud_warning', why: null },
        ...{ amount_cents: 3239, total_cents: 3239, failed_at: after(24).toISOString() },
      },
      now: after(24),
    });
    expect(await stands(order, after(25))).toEqual({ stands: 'sent_back', emailed: false });
    expect(await ask(order, after(25))).toEqual({ answer: 'sent_back', emailed: false });
  });

  it('leaves the rest of a partly refunded order to a person', async () => {
    const order = await bought({ status: 'partially_refunded' });
    await db.sql`
      UPDATE refunds SET amount_cents = 1000, tax_cents = 80 WHERE order_id = ${order.orderId}
    `;
    expect(await ask(order, after(24))).toMatchObject({ answer: 'decline', why: 'part_refunded' });
    expect(await stands(order, after(24))).toMatchObject({ why: 'part_refunded' });
    const words = { path: 'legal_rights', message: 'The rest', withDetails: false } as const;
    await requestReview(app, { ...order, ...words }, after(25));
    const [item] = await items(order);
    expect(item).toMatchObject({ evidence: { amount_cents: 2239 } });
    await decideQueueItem(app, String(item?.id), {
      founderId,
      decision: 'approve',
      now: after(26),
    });
    expect((await rows(order)).at(-1)).toMatchObject({ status: 'pending', amount: '2239' });
    expect(await licence(order)).toBe('revoked');
  });

  it('takes two presses at the same moment one after the other', async () => {
    const order = await bought();
    await ask(order, after(1));
    const both = await atOnce(
      db.sql,
      (tx) => tx`SELECT FROM orders WHERE id = ${order.orderId} FOR UPDATE`,
      [() => confirm(order, after(2)), () => confirm(order, after(2))],
    );
    expect(both.map(({ answer }) => answer).sort()).toEqual(['approved', 'refunded']);
    expect(await rows(order)).toHaveLength(1);

    const asked = await bought();
    const words = { path: 'not_working', message: 'It won’t start.', withDetails: true } as const;
    await atOnce(db.sql, (tx) => tx`SELECT FROM orders WHERE id = ${asked.orderId} FOR UPDATE`, [
      () => ask(asked, after(2)),
      () => requestReview(app, { ...asked, ...words }, after(2)),
    ]);
    expect(await rows(asked)).toHaveLength(1);
  });

  it('has nothing to refund of an order that cost nothing', async () => {
    const order = await bought();
    await db.sql.begin(async (tx) => {
      // What was charged is written once, and no order is seeded without a price.
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        UPDATE orders SET total_cents = 0, tax_cents = 0, fee_cents = 0, n_cents = 0
        WHERE id = ${order.orderId}
      `;
    });
    expect(await stands(order, after(1))).toBeNull();
    expect(await ask(order, after(1))).toEqual({ answer: 'no_order' });
  });

  it('keeps to the refund terms of the order, not to ours of today', async () => {
    const order = await bought();
    await db.sql`
      UPDATE orders SET snapshot = jsonb_set(snapshot, '{refund_window_days}', '30')
      WHERE id = ${order.orderId}
    `;
    expect(await ask(order, after(29 * 24))).toMatchObject({ answer: 'refund' });
    expect(await ask(await bought(), after(29 * 24))).toMatchObject({ answer: 'decline' });
  });
});
