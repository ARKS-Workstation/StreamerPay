import { randomUUID } from 'node:crypto';

import { RETENTION_DAYS } from '@sp/config';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { closeAccount } from './closing';
import { seedOrder, type OrderToSeed } from './fixtures';
import {
  forgetDownloads,
  forgetGoneGames,
  forgetOrderNetworks,
  forgetOrderTraces,
  forgetPaymentMessages,
  forgetPlaySessions,
} from './forgetting';
import { addPlayedMinute, playedMinutes } from './play';
import { atOnce, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2026-12-24T04:53:00Z');
/** So many days before now, and a little more when it matters. */
const ago = (days: number, minutes = 0) =>
  new Date(NOW.getTime() - days * 86_400_000 - minutes * 60_000);
const MONTHS_13 = RETENTION_DAYS.playSessions;

/** What we keep of buyers and players for a time only (policy 8, 9 and 20), as the app's role. */
describe('forgetting what buyers and players left', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;

  beforeAll(() => {
    app = postgres(db.url, {
      max: 5,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });
  beforeEach(() =>
    withoutRules((tx) => tx`TRUNCATE orders, entitlements, stripe_events, releases CASCADE`),
  );
  /** For what the database never lets happen: emptying the ledger, or a sale without its lines. */
  const withoutRules = (act: (tx: postgres.TransactionSql) => Promise<unknown>) =>
    db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await act(tx);
    });
  /** Nothing more is to come of an order's payment: its sale is in the ledger. */
  const posted = ({ orderId }: { orderId: string }) =>
    withoutRules(
      (tx) => tx`
        INSERT INTO ledger_entry_groups (idempotency_key, kind, order_id)
        VALUES (${`sale:${orderId}`}, 'sale', ${orderId})
      `,
    );

  /** What is due at `NOW` when it is kept for so many days. */
  const old = (days: number, limit = 100) => ({ before: ago(days), limit });
  /** The bank decides for the buyer. */
  const loseDispute = async (orderId: string) => {
    await db.sql`UPDATE orders SET status = 'dispute_lost' WHERE id = ${orderId}`;
    await db.sql`UPDATE disputes SET status = 'lost', outcome = 'lost' WHERE order_id = ${orderId}`;
  };

  describe('an order', () => {
    /** An order with all that a checkout and a card tell us. */
    async function bought(at: Date, more: OrderToSeed = {}) {
      const hash = (letter: string) => letter.repeat(64);
      const order = await seedOrder(db.sql, {
        ...{ at, deviceHash: hash('d'), cardFingerprint: `card${randomUUID().slice(0, 8)}` },
        ip: [
          { hash: hash('a'), keyVersion: 2 },
          { hash: hash('b'), keyVersion: 1 },
        ],
        ...more,
      });
      await db.sql`UPDATE orders SET ip_country = 'SE' WHERE id = ${order.orderId}`;
      await posted(order);
      return order;
    }
    const kept = async ({ orderId }: { orderId: string }) => {
      const [row] = await db.sql<{ network: string[]; traces: (string | null)[]; books: object }[]>`
        SELECT array_remove(array_prepend(ip_hmac, ip_hmac_earlier) || ip_key_version::text, NULL) AS network,
               ARRAY[device_id, ip_country, card_fingerprint] AS traces,
               to_jsonb(orders) - '{ip_hmac,ip_hmac_earlier,ip_key_version,device_id,ip_country}'::text[]
                 - '{card_fingerprint,updated_at}'::text[] AS books
        FROM orders WHERE id = ${orderId}
      `;
      if (!row) throw new Error('the order is gone');
      return {
        network: row.network.length,
        traces: row.traces.filter(Boolean).length,
        books: row.books,
      };
    };

    it('loses the hash of its network after 90 days, and nothing else', async () => {
      const [aged, young] = [await bought(ago(90, 1)), await bought(ago(90, -1))];
      const before = await kept(aged);
      expect(before).toMatchObject({ network: 3, traces: 3 });
      expect(await forgetOrderNetworks(app, old(90))).toBe(1);
      expect(await kept(aged)).toEqual({ ...before, network: 0 });
      expect(await kept(young)).toMatchObject({ network: 3, traces: 3 });
      expect(await forgetOrderNetworks(app, old(90))).toBe(0);
    });

    it('loses its device, country and card after 13 months, and keeps what the books need', async () => {
      const [aged, young] = [await bought(ago(MONTHS_13, 1)), await bought(ago(MONTHS_13, -1))];
      const before = await kept(aged);
      expect(await forgetOrderTraces(app, old(MONTHS_13))).toBe(1);
      expect(await kept(aged)).toEqual({ ...before, traces: 0 });
      expect(await kept(young)).toMatchObject({ traces: 3 });
      expect(await forgetOrderTraces(app, old(MONTHS_13))).toBe(0);
    });

    it('keeps them while it is still open, and loses them as soon as it is not', async () => {
      const disputed = await bought(ago(500), { status: 'disputed' });
      const refunding = await bought(ago(500));
      const [refund] = await db.sql<{ id: string }[]>`
        INSERT INTO refunds (order_id, amount_cents, path, status)
        VALUES (${refunding.orderId}, 100, 'review', 'requested') RETURNING id
      `;
      for (const forget of [forgetOrderNetworks, forgetOrderTraces]) {
        expect(await forget(app, old(MONTHS_13))).toBe(0);
      }
      for (const order of [disputed, refunding]) {
        expect(await kept(order)).toMatchObject({ network: 3, traces: 3 });
      }
      await loseDispute(disputed.orderId);
      await db.sql`UPDATE refunds SET status = 'declined' WHERE id = ${refund?.id ?? ''}`;
      for (const forget of [forgetOrderNetworks, forgetOrderTraces]) {
        expect(await forget(app, old(MONTHS_13))).toBe(2);
      }
    });

    it('goes in portions, the oldest first', async () => {
      const [first, second] = [await bought(ago(200)), await bought(ago(100))];
      expect(await forgetOrderNetworks(app, old(90, 1))).toBe(1);
      expect(await kept(first)).toMatchObject({ network: 0 });
      expect(await kept(second)).toMatchObject({ network: 3 });
    });
  });

  it('deletes what Stripe told us 90 days after it was handled, and never before it was', async () => {
    for (const [id, received, processed] of [
      ['evt_old', ago(120), ago(90, 1)],
      ['evt_late', ago(120), ago(90, -1)],
      ['evt_waits', ago(400), null],
    ] as const) {
      await db.sql`
        INSERT INTO stripe_events (event_id, type, payload, received_at, processed_at)
        VALUES (${id}, 'charge.succeeded', '{"name":"Maya Lind"}', ${received}, ${processed})
      `;
    }
    expect(await forgetPaymentMessages(app, old(90))).toBe(1);
    const left = await db.sql`SELECT event_id FROM stripe_events ORDER BY event_id`;
    expect(left.map((row) => row.event_id as string)).toEqual(['evt_late', 'evt_waits']);
  });

  describe('a game', () => {
    /** Somebody's copy of the horror game, which is not from an order unless one is given. */
    async function copy(orderId?: string) {
      if (orderId) {
        const [mine] = await db.sql<{ id: string; userId: string }[]>`
          SELECT id, user_id AS "userId" FROM entitlements WHERE order_id = ${orderId}
        `;
        return {
          entitlementId: mine?.id ?? '',
          userId: mine?.userId ?? '',
          installId: randomUUID(),
        };
      }
      const email = `${randomUUID()}@player.test`;
      const [mine] = await db.sql<{ id: string; userId: string }[]>`
        WITH person AS (
          INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id)
        INSERT INTO entitlements (user_id, game_id, kind, created_at)
        SELECT person.id, games.id, 'review', ${ago(900)} FROM person, games WHERE slug = 'horror'
        RETURNING id, user_id AS "userId"
      `;
      return { entitlementId: mine?.id ?? '', userId: mine?.userId ?? '', installId: randomUUID() };
    }
    type Copy = Awaited<ReturnType<typeof copy>>;
    /** The number of a minute, counted in minutes since 1970 as a session holds them. */
    const minute = (at: Date, plus = 0) => Math.floor(at.getTime() / 60_000) + plus;
    /** A session of so many minutes, one after the other. */
    async function played(
      { entitlementId, installId }: Copy,
      { from, minutes, ended = true }: { from: Date; minutes: number; ended?: boolean },
    ) {
      const id = randomUUID();
      await db.sql`
        INSERT INTO play_sessions
          (session_id, entitlement_id, install_id, version, platform, started_at, ended_at, covered)
        VALUES (${id}, ${entitlementId}, ${installId}, '1.0.0', 'windows', ${from},
                ${ended ? new Date(from.getTime() + minutes * 60_000) : null},
                ${`{[${minute(from)},${minute(from, minutes)})}`}::int4multirange)
      `;
      return id;
    }
    const sessions = async ({ entitlementId }: Copy) => {
      const rows = await db.sql<{ id: string }[]>`
        SELECT session_id AS id FROM play_sessions WHERE entitlement_id = ${entitlementId}
        ORDER BY started_at, session_id
      `;
      return rows.map(({ id }) => id);
    };
    const total = ({ entitlementId }: Copy) => playedMinutes(app, entitlementId);

    it('keeps how long it was played when the sessions go after 13 months', async () => {
      const [mine, other] = [await copy(), await copy()];
      await played(mine, { from: ago(500), minutes: 90 });
      // It ended just before the period began, or just after; the last one never ended at all.
      await played(mine, { from: ago(MONTHS_13, 61), minutes: 60 });
      const late = await played(mine, { from: ago(MONTHS_13, 60), minutes: 61 });
      await played(mine, { from: ago(450), minutes: 5, ended: false });
      const theirs = await played(other, { from: ago(10), minutes: 7 });
      expect(await total(mine)).toBe(90 + 62 + 5);
      expect(await forgetPlaySessions(app, old(MONTHS_13))).toBe(3);
      expect(await sessions(mine)).toEqual([late]);
      expect(await sessions(other)).toEqual([theirs]);
      expect([await total(mine), await total(other)]).toEqual([90 + 62 + 5, 7]);
      // Once more changes nothing, and later on the last one goes as well.
      expect(await forgetPlaySessions(app, old(MONTHS_13))).toBe(0);
      expect(await total(mine)).toBe(157);
      expect(await forgetPlaySessions(app, { before: ago(MONTHS_13, -2), limit: 9 })).toBe(1);
      expect(await total(mine)).toBe(157);
    });

    it('counts a minute once that two devices had, whichever goes first', async () => {
      const mine = await copy();
      // An hour on one device, and on the other from its middle until long after.
      await played(mine, { from: ago(MONTHS_13, 100), minutes: 60 });
      await played(mine, { from: ago(MONTHS_13, 70), minutes: 120 });
      expect(await total(mine)).toBe(150);
      expect(await forgetPlaySessions(app, old(MONTHS_13))).toBe(1);
      expect(await total(mine)).toBe(150);
      expect(await forgetPlaySessions(app, { before: ago(MONTHS_13 - 0.9), limit: 9 })).toBe(1);
      expect(await total(mine)).toBe(150);
    });

    it('counts them once when two runs come at the same moment', async () => {
      const mine = await copy();
      await played(mine, { from: ago(500), minutes: 90 });
      const counts = await atOnce(
        db.sql,
        (tx) => tx`SELECT 1 FROM entitlements WHERE id = ${mine.entitlementId} FOR UPDATE`,
        [
          () => forgetPlaySessions(app, old(MONTHS_13)),
          () => forgetPlaySessions(app, old(MONTHS_13)),
        ],
      );
      expect([...counts].sort()).toEqual([0, 1]);
      expect(await total(mine)).toBe(90);
    });

    it('leaves a session that goes on, however long ago it began', async () => {
      const mine = await copy();
      const { entitlementId, installId } = mine;
      const sessionId = await played(mine, { from: ago(500), minutes: 5, ended: false });
      const beat = await app.begin((tx) =>
        addPlayedMinute(tx, { entitlementId, installId }, { sessionId, seq: 6 }, NOW),
      );
      expect(beat.status).toBe('ok');
      expect(await forgetPlaySessions(app, old(MONTHS_13))).toBe(0);
      expect(await total(mine)).toBe(6);
      // Nor does it stand in the way of another licence's, of which one stopped without an end.
      const other = await copy();
      await played(other, { from: ago(450), minutes: 5, ended: false });
      expect(await forgetPlaySessions(app, old(MONTHS_13, 1))).toBe(1);
      expect([await total(mine), await total(other)]).toEqual([6, 5]);
    });

    it('keeps sessions and downloads for an order that is still open', async () => {
      const { orderId } = await seedOrder(db.sql, { at: ago(500), status: 'disputed' });
      const mine = await copy(orderId);
      await played(mine, { from: ago(499), minutes: 30 });
      await downloaded(mine, ago(499));
      expect(await forgetPlaySessions(app, old(MONTHS_13))).toBe(0);
      expect(await forgetDownloads(app, old(MONTHS_13))).toBe(0);
      await loseDispute(orderId);
      expect(await forgetPlaySessions(app, old(MONTHS_13))).toBe(1);
      expect(await forgetDownloads(app, old(MONTHS_13))).toBe(1);
    });

    let releases = 0;
    /** A download of a new release of the horror game. */
    async function downloaded({ entitlementId }: Copy, at: Date) {
      releases += 1;
      await db.sql`
        WITH build AS (
          INSERT INTO releases (game_id, platform, channel, version, manifest_seq, required,
            min_supported, size_bytes, sha256, object_key, manifest, signature, key_id)
          SELECT id, 'windows', 'stable', '1.0.0', ${releases}, false, '1.0.0', 1, repeat('a', 64),
                 'builds/horror.zip', 'x', 'x', 'release-1'
          FROM games WHERE slug = 'horror' RETURNING id
        )
        INSERT INTO downloads (entitlement_id, release_id, created_at)
        SELECT ${entitlementId}, id, ${at} FROM build
      `;
    }

    it('keeps what was downloaded for 13 months', async () => {
      const mine = await copy();
      for (const at of [ago(MONTHS_13, 1), ago(MONTHS_13, -1)]) await downloaded(mine, at);
      expect(await forgetDownloads(app, old(MONTHS_13))).toBe(1);
      const left = await db.sql`SELECT created_at FROM downloads`;
      expect(left.map((row) => row.created_at as Date)).toEqual([ago(MONTHS_13, -1)]);
    });

    /** A device with its licence, a chapter that was reached, and a code from its activation. */
    async function activated({ entitlementId, userId, installId }: Copy) {
      const [device] = await db.sql<{ id: string }[]>`
        INSERT INTO devices (install_id, user_id, game_id, platform, entitlement_id, device_name,
                             first_seen, last_seen)
        SELECT ${installId}, ${userId}, id, 'windows', ${entitlementId}, 'MAYA-PC', ${ago(800)},
               ${ago(700)}
        FROM games WHERE slug = 'horror' RETURNING id
      `;
      await db.sql`
        INSERT INTO refresh_tokens (id, token_hash, device_id, issued_at, expires_at)
        VALUES (${randomUUID()}, ${randomUUID().replaceAll('-', '').repeat(2)}, ${device?.id ?? ''},
                ${ago(800)}, ${ago(740)})
      `;
      await db.sql`
        INSERT INTO licence_tokens (jti, kid, entitlement_id, install_id, issued_at, expires_at)
        VALUES (${randomUUID()}, 'k1', ${entitlementId}, ${installId}, ${ago(800)}, ${ago(770)})
      `;
      await db.sql`
        INSERT INTO game_events (event_id, entitlement_id, type, chapter_id, occurred_at)
        VALUES (${randomUUID()}, ${entitlementId}, 'chapter', 'attic', ${ago(799)})
      `;
      for (const version of ['1.0', '1.1']) {
        await db.sql`
          INSERT INTO terms_acceptances (user_id, document, version, entitlement_id, install_id)
          VALUES (${userId}, 'eula', ${version}, ${entitlementId}, ${installId})
        `;
      }
    }
    const left = async ({ entitlementId, installId }: Copy) => {
      const [row] = await db.sql`
        SELECT (SELECT count(*)::int FROM devices WHERE entitlement_id = e.id) AS devices,
               (SELECT count(*)::int FROM terms_acceptances
                WHERE entitlement_id = e.id AND install_id = ${installId}) AS installs,
               (SELECT count(*)::int FROM licence_tokens WHERE entitlement_id = e.id) AS licences,
               (SELECT count(*)::int FROM game_events WHERE entitlement_id = e.id) AS chapters,
               earlier_minutes AS minutes, status
        FROM entitlements e WHERE id = ${entitlementId}
      `;
      return row;
    };
    const ALL = { devices: 1, installs: 2, licences: 1, chapters: 1, minutes: 40 };
    const NOTHING = {
      ...{ devices: 0, installs: 0, licences: 0, chapters: 0, minutes: 0, status: 'revoked' },
    };
    /** A copy that was activated and played long ago. */
    async function used(orderId?: string): Promise<Copy> {
      const mine = await copy(orderId);
      await activated(mine);
      await played(mine, { from: ago(500), minutes: 40 });
      await forgetPlaySessions(app, old(MONTHS_13));
      return mine;
    }
    const revoke = ({ entitlementId }: Copy, at: Date) =>
      app`UPDATE entitlements SET status = 'revoked', revoked_at = ${at} WHERE id = ${entitlementId}`;

    it('takes its devices, licences, chapters and playtime with it, 30 days after it went', async () => {
      const [gone, justGone, theirs] = [await used(), await used(), await used()];
      await revoke(gone, ago(30, 1));
      await revoke(justGone, ago(30, -1));
      expect(await forgetGoneGames(app, old(30))).toBe(1);
      expect(await left(gone)).toEqual(NOTHING);
      expect(await left(justGone)).toEqual({ ...ALL, status: 'revoked' });
      expect(await left(theirs)).toEqual({ ...ALL, status: 'active' });
      expect(await total(theirs)).toBe(40);
      const [tokens] = await db.sql`SELECT count(*)::int AS n FROM refresh_tokens`;
      expect(tokens).toEqual({ n: 2 });
      expect(await forgetGoneGames(app, old(30))).toBe(0);
    });

    it('keeps them while a refund is under way, which may fail', async () => {
      const { orderId } = await seedOrder(db.sql, { at: ago(900) });
      await posted({ orderId });
      const mine = await used(orderId);
      await revoke(mine, ago(100));
      const [refund] = await db.sql<{ id: string }[]>`
        INSERT INTO refunds (order_id, amount_cents, path, status)
        VALUES (${orderId}, 100, 'self_serve', 'pending') RETURNING id
      `;
      expect(await forgetGoneGames(app, old(30))).toBe(0);
      await db.sql`UPDATE refunds SET status = 'succeeded' WHERE id = ${refund?.id ?? ''}`;
      expect(await forgetGoneGames(app, old(30))).toBe(1);
      expect(await left(mine)).toEqual(NOTHING);
    });

    it('leaves nothing for a deleted account to wait for, not even its playtime', async () => {
      const mine = await used();
      await closeAccount(app, { userId: mine.userId, scope: 'account', now: ago(1) });
      expect(await left(mine)).toEqual({ ...NOTHING, minutes: 40 });
      expect(await forgetGoneGames(app, old(30))).toBe(1);
      expect(await left(mine)).toEqual(NOTHING);
    });

    it('does not let the application say how long somebody played', async () => {
      const mine = await copy();
      await expect(
        app`UPDATE entitlements SET earlier_minutes = 0 WHERE id = ${mine.entitlementId}`,
      ).rejects.toThrow('permission denied');
    });
  });
});
