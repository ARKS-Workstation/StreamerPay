import { randomUUID } from 'node:crypto';

import { REFUND_REVIEW_DAYS } from '@sp/config';
import { generateKeyEntry, parseKeyring } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { closeAccount } from './closing';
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
import { QUEUE_KINDS, type QueueEvidence } from './queue-kinds';
import {
  askForRefund,
  confirmRefund,
  followRequests,
  refundStanding,
  requestReview,
} from './refund-requests';
import { refundByItself } from './refunds';
import { atOnce, someoneWaits, useMigratedDatabase } from './test-helpers';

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
    const open = {
      ...{ stands: 'open', until: after(14 * 24), maxPlayMinutes: 120, answer: 'refund' },
    };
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
      answer: 'refund',
      waits: true,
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
        rules: { asked_at: now.toISOString(), say: 'no_playtime' },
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

  it('reaches one that needs a person behind any number that wait for their buyer', async () => {
    const waits = [await bought(), await bought()];
    for (const order of waits) await ask(order, after(1));
    const stuck = await bought();
    await played(stuck, null);
    // Asked for at the same moment, but for less than a clock of JavaScript can tell.
    await ask(stuck, after(1));
    await db.sql`
      UPDATE refunds SET created_at = created_at + interval '300 microseconds'
      WHERE order_id = ${stuck.orderId}
    `;
    expect(await followRequests(app, after(50), 1)).toMatchObject({ reviewed: 1, failures: [] });
    expect(await items(stuck)).toMatchObject([{ status: 'open' }]);
    for (const order of waits) expect(await rows(order)).toMatchObject([{ status: 'requested' }]);
  });

  it('goes to a person that was asked for in the hour by which the clocks went back', async () => {
    const paid = new Date('2027-10-28T22:30:00Z');
    const order = await bought({ at: paid });
    await played(order, null);
    // 6 PM in New York, half an hour before the window ends by the time of day.
    const now = new Date('2027-11-11T23:00:00Z');
    const theirs = { ...asking(order), timeZone: 'America/New_York' };
    expect(await askForRefund(app, theirs, now)).toMatchObject({ answer: 'sync' });
    await followRequests(app, new Date(now.getTime() + 48 * HOUR));
    expect(await rows(order)).toMatchObject([{ path: 'review', status: 'requested', asked: now }]);
    expect(await items(order)).toMatchObject([{ evidence: { path: 'no_playtime' } }]);
  });

  it('gives it to whoever has deleted their account since, as soon as our rules say yes', async () => {
    const leave = ({ userId }: Bought, now: Date) =>
      closeAccount(app, { userId, scope: 'account', now });
    const order = await bought();
    await ask(order, after(24));
    await leave(order, after(25));
    expect(await followRequests(app, after(25))).toMatchObject({ reviewed: 0, approved: 1 });
    expect(await rows(order)).toMatchObject([
      { path: 'self_serve', status: 'pending', reason: 'never_activated', asked: after(24) },
    ]);
    expect(await followRequests(app, after(26))).toMatchObject({ approved: 0 });

    // One that lacks playtime still has two days to get it, and then a person decides.
    const silent = await bought();
    await played(silent, null);
    await ask(silent, after(24));
    await leave(silent, after(25));
    await followRequests(app, after(26));
    expect(await rows(silent)).toMatchObject([{ path: 'self_serve', status: 'requested' }]);
    await followRequests(app, after(24 + 48));
    expect(await rows(silent)).toMatchObject([{ path: 'review', status: 'requested' }]);
    // One that had ended when they left is nobody's to approve: they had played on.
    const player = await bought();
    const device = await played(player, 30, { seen: after(24) });
    expect(await ask(player, after(24))).toMatchObject({ answer: 'refund' });
    await plays(player.licenceId, device, 121, after(24));
    await leave(player, after(27));
    await followRequests(app, after(27));
    expect(await rows(player)).toMatchObject([{ status: 'canceled' }]);
  });

  it('takes none for an account that is being deleted: nothing says any more how it was played', async () => {
    const settledAndPlayed = async () => {
      const order = await bought();
      await online(await played(order, 300), after(24));
      // Its sale is in the ledger, so what the game told us goes with the account.
      await db.sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          INSERT INTO ledger_entry_groups (idempotency_key, kind, order_id)
          VALUES (${`alloc:${order.orderId}`}, 'sale', ${order.orderId})
        `;
      });
      expect(await ask(order, after(24))).toMatchObject({ why: 'played_too_long' });
      return order;
    };
    const words = { path: 'legal_rights', message: 'Now.', withDetails: false } as const;
    for (const request of [
      (order: Bought) => ask(order, after(25)),
      (order: Bought) => confirm(order, after(25)),
      (order: Bought) => requestReview(app, { ...order, ...words }, after(25)),
    ]) {
      const order = await settledAndPlayed();
      // The deletion has the order first, and the request waits for it.
      let asked: Promise<unknown> = Promise.resolve();
      let left: Promise<unknown> = Promise.resolve();
      await db.sql.begin(async (tx) => {
        await tx`SELECT FROM orders WHERE id = ${order.orderId} FOR UPDATE`;
        left = closeAccount(app, { userId: order.userId, scope: 'account', now: after(25) });
        await someoneWaits(db.sql);
        asked = request(order);
        await someoneWaits(db.sql, 2);
      });
      expect(await left).toBe('account');
      expect(await asked).toEqual({ answer: 'no_order' });
      expect(await rows(order)).toEqual([]);
    }
    expect(await followRequests(app, after(26))).toMatchObject({ approved: 0, reviewed: 0 });

    // One that has the order first is there when the account goes, and keeps what it is judged by.
    const order = await settledAndPlayed();
    const [reviewed, closed] = await atOnce<unknown>(
      db.sql,
      (tx) => tx`SELECT FROM orders WHERE id = ${order.orderId} FOR UPDATE`,
      [
        () => requestReview(app, { ...order, ...words }, after(25)),
        async () => {
          await someoneWaits(db.sql);
          return closeAccount(app, { userId: order.userId, scope: 'account', now: after(25) });
        },
      ],
    );
    expect([reviewed, closed]).toEqual([{ answer: 'in_review', path: 'legal_rights' }, 'account']);
    expect(await items(order)).toMatchObject([
      { evidence: { minutes_played: 300, rules: { say: 'played_too_long' } } },
    ]);
    const [kept] = await db.sql`
      SELECT count(*)::int AS n FROM play_sessions WHERE entitlement_id = ${order.licenceId}
    `;
    expect(kept).toEqual({ n: 1 });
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
      // It says what we answered before, and no time that passes makes a yes of that (8.3).
      const [again] = (await items(order)).filter(({ status }) => status === 'open');
      expect(again).toMatchObject({
        default_at: null,
        evidence: { declined: { at: after(510).toISOString(), why: reason } },
      });
      const item = await getQueueItem(app, String(again?.id));
      const { show } = QUEUE_KINDS.review_refund;
      expect(show(item?.evidence as QueueEvidence['review_refund'])).toContainEqual({
        heading: 'What we answered before',
        rows: [{ label: 'Declined', value: { at: after(510).toISOString() } }],
        text: reason,
      });
      await applyQueueRules(app, after(600 + 30 * 24));
      expect((await rows(order)).map(({ status }) => status)).toEqual(['declined', 'requested']);
    });

    it('leaves the change of mind that a declined request began with', async () => {
      const order = await bought();
      const device = await played(order, null);
      const [first, later] = [after(13 * 24), after(15 * 24)];
      expect(await ask(order, first)).toMatchObject({ answer: 'sync' });
      await review(order, after(13 * 24 + 1));
      // Whoever decides reads that it was in time, and what our rules wait for.
      expect(await items(order)).toMatchObject([
        { evidence: { rules: { asked_at: first.toISOString(), say: 'sync' } } },
      ]);
      const no = { founderId, decision: 'decline', reason: 'No crash in your logs.', now: later };
      await decideQueueItem(app, await itemOf(order), no);
      // They get it online the same day, one day after the window, and play for ten minutes.
      await plays(order.licenceId, device, 10, later);
      const online_ = after(15 * 24 + 1);
      await online(device, online_);
      expect(await stands(order, online_)).toEqual({
        ...{ stands: 'with_buyer', askedAt: first, until: after(20 * 24), answer: 'refund' },
        // No request is open: they have to ask once more.
        waits: false,
      });
      expect(await ask(order, online_)).toMatchObject({ answer: 'refund' });
      expect((await rows(order)).at(-1)).toMatchObject({ path: 'self_serve', asked: first });
      expect(await confirm(order, online_)).toMatchObject({ answer: 'approved' });
    });

    it('counts today where that is better, and nothing of a request a week old', async () => {
      const decline = async (order: Bought, now: Date) =>
        decideQueueItem(app, await itemOf(order), {
          ...{ founderId, decision: 'decline', reason: 'It starts here.', now },
        });
      // Still in time: they go online and have it, and no person is asked once more.
      const early = await bought();
      await played(early, null);
      await ask(early, after(24));
      await review(early, after(25));
      await decline(early, after(80));
      expect(await ask(early, after(81))).toMatchObject({ answer: 'sync' });
      expect((await rows(early)).at(-1)).toMatchObject({ asked: after(81) });

      const late = await bought();
      await played(late, null);
      await ask(late, after(13 * 24));
      await review(late, after(13 * 24));
      await decline(late, after(19 * 24));
      expect(await ask(late, after(20 * 24))).toMatchObject({ answer: 'decline', why: 'too_late' });
    });

    const decline = async (order: Bought, now: Date) => {
      const open = (await items(order)).find(({ status }) => status === 'open');
      const no = { founderId, decision: 'decline', reason: 'It starts here.', now };
      await decideQueueItem(app, String(open?.id), no);
    };

    it('counts the day of the first request also after a second no', async () => {
      const order = await bought();
      const device = await played(order, null);
      const [first, day16] = [after(13 * 24), after(16 * 24)];
      await ask(order, first);
      await followRequests(app, after(15 * 24));
      await decline(order, after(15 * 24 + 1));
      const goesOn = { stands: 'with_buyer', askedAt: first, until: after(20 * 24) };
      expect(await stands(order, day16)).toMatchObject({ ...goesOn, answer: 'review' });

      // They try another way first, which a founder turns down as well.
      await review(order, day16, 'legal_rights');
      const [second] = (await items(order)).filter(({ status }) => status === 'open');
      expect(second).toMatchObject({
        evidence: { rules: { asked_at: first.toISOString(), say: 'no_playtime' } },
      });
      await decline(order, after(16 * 24 + 1));
      expect(await stands(order, after(16 * 24 + 2))).toMatchObject(goesOn);
      const online_ = after(16 * 24 + 3);
      await plays(order.licenceId, device, 10, after(16 * 24 + 2));
      await online(device, online_);
      expect(await ask(order, online_)).toMatchObject({ answer: 'refund' });
      expect((await rows(order)).filter(({ status }) => status === 'requested')).toMatchObject([
        { path: 'self_serve', asked: first },
      ]);
      expect(await confirm(order, online_)).toMatchObject({ answer: 'approved' });

      // Where two of them would do it is the first, since the 48 hours began with it (6.3).
      const twice = await bought();
      await played(twice, null);
      for (const day of [12 * 24, 13 * 24 + 12]) {
        await review(twice, after(day));
        await decline(twice, after(day + 1));
      }
      expect(await stands(twice, after(14 * 24 + 12))).toMatchObject({
        ...{ askedAt: after(12 * 24), answer: 'review' },
      });
    });

    it('goes by a later request where they have played on since the first', async () => {
      const order = await bought();
      const device = await played(order, 10, { from: after(1) });
      const [first, later] = [after(9 * 24), after(12 * 24)];
      await review(order, first);
      await decline(order, after(9 * 24 + 1));
      // More than the two hours that a request allows, and it is still less than the limit in all.
      await db.sql`UPDATE orders SET snapshot = jsonb_set(snapshot, '{refund_max_play_minutes}', '240')
        WHERE id = ${order.orderId}`;
      await plays(order.licenceId, device, 130, after(10 * 24));
      await review(order, later);
      await decline(order, after(12 * 24 + 1));
      const day15 = after(15 * 24);
      await online(device, day15);
      expect(await stands(order, day15)).toMatchObject({
        ...{ stands: 'with_buyer', askedAt: later, until: after(19 * 24), answer: 'refund' },
      });
      // And by none that is over: a week after the first, only the later one is left.
      expect(await stands(order, after(19 * 24))).toMatchObject({ stands: 'over' });
    });

    it('goes by the first request when more play came to light than the one that waits allows', async () => {
      /** A no on day 5 to somebody who then plays on, on a computer that is not online. */
      const hidden = async () => {
        const order = await bought();
        const desk = await played(order, 100, { from: after(1), name: 'Desk' });
        await online(desk, after(5 * 24));
        await review(order, after(5 * 24));
        await decline(order, after(5 * 24 + 1));
        const laptop = await played(order, null, { seen: after(2), name: 'Laptop' });
        await online(desk, after(7 * 24));
        expect(await ask(order, after(7 * 24))).toMatchObject({ answer: 'sync' });
        expect((await rows(order)).at(-1)).toMatchObject({ asked: after(7 * 24) });
        // It has thirty minutes from the day before they asked again: 130 in all, and 100 by day 5.
        await plays(order.licenceId, laptop, 30, after(6 * 24));
        for (const device of [desk, laptop]) await online(device, after(9 * 24));
        return order;
      };
      const waiting = ({ status }: Record<string, unknown>) => status === 'requested';
      const here = await hidden();
      const first = { stands: 'with_buyer', askedAt: after(5 * 24), answer: 'refund' };
      expect(await stands(here, after(9 * 24))).toMatchObject({ ...first, waits: false });
      expect(await ask(here, after(9 * 24))).toMatchObject({ answer: 'refund' });
      expect((await rows(here)).filter(waiting)).toMatchObject([{ asked: after(5 * 24) }]);
      expect(await confirm(here, after(9 * 24))).toMatchObject({ answer: 'approved' });

      // The job leaves it to a buyer who is there, and does it for one who has left.
      const [idle, gone] = [await hidden(), await hidden()];
      await closeAccount(app, { userId: gone.userId, scope: 'account', now: after(9 * 24) });
      expect(await followRequests(app, after(9 * 24))).toMatchObject({ approved: 1, failures: [] });
      expect((await rows(idle)).filter(waiting)).toMatchObject([{ asked: after(5 * 24) }]);
      expect(await stands(idle, after(9 * 24))).toMatchObject({ ...first, waits: true });
      expect((await rows(gone)).filter(({ status }) => status === 'pending')).toMatchObject([
        { reason: 'little_played', asked: after(5 * 24) },
      ]);
    });

    it('says what a device told us of that we could not count', async () => {
      const order = await bought();
      const now = after(5 * 24);
      await online(await played(order, 40), now);
      await db.sql`
        UPDATE play_sessions SET refused_minutes = 600 WHERE entitlement_id = ${order.licenceId}
      `;
      const path = 'unclear_playtime';
      expect(await ask(order, now)).toEqual({ answer: 'in_review', path });
      expect(await stands(order, now)).toEqual({ stands: 'with_us', askedAt: now, path });
      const evidence = { path, minutes_played: 40, refused_minutes: 600 };
      expect(await items(order)).toMatchObject([{ evidence }]);
      const item = await getQueueItem(app, await itemOf(order));
      const [request] = QUEUE_KINDS.review_refund.show(
        item?.evidence as QueueEvidence['review_refund'],
      );
      expect(request?.rows).toContainEqual({
        ...{ label: 'Not counted', value: { text: '600 minutes, by a clock that was wrong' } },
      });
      // Nobody asked the buyer for crash logs, so they have not refused them.
      const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
      const sections = item ? await liveEvidence({ sql: app, sealing }, item) : [];
      expect(sections.map(({ heading }) => heading)).toEqual(['Activation']);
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
