import { randomUUID } from 'node:crypto';

import type postgres from 'postgres';
import { describe, expect, it } from 'vitest';

import { insertEntryGroup } from './ledger.js';
import {
  asApp,
  type PaidOrderFixture,
  seedPaidOrder,
  useMigratedDatabase,
} from './test-helpers.js';

describe('payouts and game data (plan 4.1, 4.2, 7, 8)', () => {
  const db = useMigratedDatabase();
  const availableAt = new Date(Date.now() - 86_400_000);

  /** A credited, unreferred sale; returns its commission line (762 cents on the streamer). */
  async function commissionLine(name: string): Promise<{ f: PaidOrderFixture; lineId: string }> {
    const f = await seedPaidOrder(db.sql, name, { referred: false });
    const sale = await db.sql.begin((tx) =>
      insertEntryGroup(tx, {
        key: `alloc:${f.orderId}`,
        kind: 'sale',
        orderId: f.orderId,
        lines: [
          {
            accountType: 'creator',
            accountId: f.creatorId,
            line: 'commission',
            amountCents: 762n,
            availableAt,
          },
          { accountType: 'platform', line: 'platform_share', amountCents: 127n, availableAt },
          {
            accountType: 'publisher',
            accountId: f.publisherId,
            line: 'publisher_share',
            amountCents: 1651n,
            availableAt,
          },
        ],
      }),
    );
    return { f, lineId: sale.entries[0]?.id ?? '' };
  }

  async function profile(creatorId: string): Promise<string> {
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO payout_profiles (creator_id, version, bank_details_encrypted, key_version, account_hmac,
        hmac_key_version, payout_name, country)
      VALUES (${creatorId}, 1, ${Buffer.alloc(48, 9)}, 1, ${'a'.repeat(64)}, 1, 'Maya Streamer', 'SE')
      RETURNING id
    `;
    return row?.id ?? '';
  }

  async function batch(period: string): Promise<string> {
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO payout_batches (period) VALUES (${period}) RETURNING id
    `;
    return row?.id ?? '';
  }

  /** A payout of the given lines, written in one transaction. */
  const payout = (
    sql: postgres.Sql,
    batchId: string,
    creatorId: string,
    profileId: string,
    amount: number,
    lines: string[],
  ) =>
    sql.begin(async (tx) => {
      const [row] = await tx<{ id: string }[]>`
        INSERT INTO payouts (batch_id, creator_id, payout_profile_id, amount_cents)
        VALUES (${batchId}, ${creatorId}, ${profileId}, ${amount}) RETURNING id
      `;
      for (const line of lines) {
        await tx`INSERT INTO payout_items (payout_id, ledger_entry_id) VALUES (${row?.id ?? ''}, ${line})`;
      }
      return row?.id ?? '';
    });

  describe('payouts (plan 7)', () => {
    it('keeps a ledger line in at most one unreleased payout item', async () => {
      const { f, lineId } = await commissionLine('pay_once');
      const profileId = await profile(f.creatorId);
      const march = await batch('2027-03-01');
      const april = await batch('2027-04-01');
      const first = await payout(db.sql, march, f.creatorId, profileId, 762, [lineId]);
      await expect(payout(db.sql, april, f.creatorId, profileId, 762, [lineId])).rejects.toThrow(
        /payout_items_one_open_per_line/,
      );
      // A failed transfer releases its items, and the line can be paid in a later batch (7.3).
      await db.sql`UPDATE payouts SET status = 'exported' WHERE id = ${first}`;
      await db.sql`UPDATE payouts SET status = 'failed', failed_at = now(), failure_reason = 'account closed' WHERE id = ${first}`;
      await db.sql`UPDATE payout_items SET released_at = now() WHERE payout_id = ${first}`;
      await payout(db.sql, april, f.creatorId, profileId, 762, [lineId]);
      await expect(
        db.sql`UPDATE payout_items SET released_at = NULL WHERE payout_id = ${first}`,
      ).rejects.toThrow(/only ever released, once/);
    });

    it("pays only the payee's own lines, netted to the payout's amount, never a negative amount", async () => {
      const { f, lineId } = await commissionLine('pay_net');
      const other = await commissionLine('pay_other');
      const profileId = await profile(f.creatorId);
      const may = await batch('2027-05-01');
      await expect(
        payout(db.sql, may, f.creatorId, profileId, 762, [other.lineId]),
      ).rejects.toThrow(/only lines on its payee's own account/);
      await expect(payout(db.sql, may, f.creatorId, profileId, 800, [lineId])).rejects.toThrow(
        /is 800 cents but its lines net to 762/,
      );
      await expect(payout(db.sql, may, f.creatorId, profileId, -5, [])).rejects.toThrow(
        /payouts_amount_cents_check/,
      );
    });

    it('moves batches and payouts only forward, with the bank file hash and reference recorded', async () => {
      const { f, lineId } = await commissionLine('pay_forward');
      const profileId = await profile(f.creatorId);
      const june = await batch('2027-06-01');
      const id = await payout(db.sql, june, f.creatorId, profileId, 762, [lineId]);
      const [founder] = await db.sql<{ id: string }[]>`
        INSERT INTO users (email, email_normalized) VALUES ('pf@group.test', 'pf@group.test') RETURNING id
      `;
      await expect(
        db.sql`UPDATE payout_batches SET status = 'exported' WHERE id = ${june}`,
      ).rejects.toThrow(/payout_batches_check/);
      await db.sql`UPDATE payout_batches SET status = 'approved', approved_by = ${founder?.id ?? ''}, approved_at = now() WHERE id = ${june}`;
      await db.sql`UPDATE payout_batches SET status = 'exported', exported_at = now(), file_sha256 = ${'b'.repeat(64)} WHERE id = ${june}`;
      await expect(
        db.sql`UPDATE payout_batches SET status = 'draft', approved_by = NULL, approved_at = NULL, exported_at = NULL, file_sha256 = NULL WHERE id = ${june}`,
      ).rejects.toThrow(/only moves forward/);
      await expect(
        db.sql`UPDATE payouts SET status = 'paid', paid_at = now(), bank_reference = 'REF1' WHERE id = ${id}`,
      ).rejects.toThrow(/included, exported, then paid or failed/);
      await db.sql`UPDATE payouts SET status = 'exported' WHERE id = ${id}`;
      // Paid needs its date and the bank's reference.
      await expect(db.sql`UPDATE payouts SET status = 'paid' WHERE id = ${id}`).rejects.toThrow(
        /payouts_check/,
      );
      await db.sql`UPDATE payouts SET status = 'paid', paid_at = now(), bank_reference = 'REF1' WHERE id = ${id}`;
      await expect(db.sql`UPDATE payouts SET amount_cents = 1 WHERE id = ${id}`).rejects.toThrow(
        /keeps its batch, payee, profile and amount/,
      );
    });

    it('never lets the application rewrite bank details, only record their checks', async () => {
      const { f } = await commissionLine('pay_profile');
      const profileId = await profile(f.creatorId);
      await expect(
        asApp(
          db.sql,
          (tx) =>
            tx`UPDATE payout_profiles SET account_hmac = ${'c'.repeat(64)} WHERE id = ${profileId}`,
        ),
      ).rejects.toThrow(/permission denied/);
      await asApp(
        db.sql,
        (tx) => tx`UPDATE payout_profiles SET verified_at = now() WHERE id = ${profileId}`,
      );
      await expect(
        db.sql`INSERT INTO payout_profiles (creator_id, version, bank_details_encrypted, key_version, account_hmac,
          hmac_key_version, payout_name, country)
          VALUES (${f.creatorId}, 2, ${Buffer.alloc(48, 9)}, 1, 'not-a-hash', 1, 'Maya', 'SE')`,
      ).rejects.toThrow(/payout_profiles_account_hmac_check/);
    });
  });

  describe('releases (plan 8.4)', () => {
    async function release(gameId: string, channel: string, seq: number, version = '1.0.0') {
      await db.sql`
        INSERT INTO releases (game_id, platform, channel, version, manifest_seq, required, min_supported,
          size_bytes, sha256, object_key, manifest, signature, key_id)
        VALUES (${gameId}, 'windows', ${channel}, ${version}, ${seq}, false, '1.0.0', 1048576, ${'d'.repeat(64)},
          ${`builds/${randomUUID()}.zip`}, ${Buffer.from('{"v":1}')}, ${Buffer.from('sig')}, 'release-2027-1')
      `;
    }

    it('rejects a manifest_seq that is not above the latest for the game, platform and channel', async () => {
      const [game] = await db.sql<{ id: string }[]>`SELECT id FROM games WHERE slug = 'cozy'`;
      const gameId = game?.id ?? '';
      await release(gameId, 'stable', 5);
      await expect(release(gameId, 'stable', 4, '0.9.0')).rejects.toThrow(
        /manifest_seq 4 is not above the latest \(5\)/,
      );
      await expect(release(gameId, 'stable', 5, '1.0.1')).rejects.toThrow(
        /is not above the latest/,
      );
      // A rollback is a new manifest with a higher sequence that points at the older build.
      await release(gameId, 'stable', 6, '0.9.0');
      // Channels count separately.
      await release(gameId, 'playtest', 1);
    });

    it('never changes a signed release, and publishes it only after its hash was verified', async () => {
      const [game] = await db.sql<{ id: string }[]>`SELECT id FROM games WHERE slug = 'szr'`;
      await release(game?.id ?? '', 'early', 1);
      const [row] = await db.sql<
        { id: string }[]
      >`SELECT id FROM releases WHERE game_id = ${game?.id ?? ''}`;
      const id = row?.id ?? '';
      await expect(
        db.sql`UPDATE releases SET published_at = now() WHERE id = ${id}`,
      ).rejects.toThrow(/releases_check/);
      await db.sql`UPDATE releases SET hash_verified_at = now() WHERE id = ${id}`;
      await db.sql`UPDATE releases SET published_at = now() WHERE id = ${id}`;
      await expect(
        db.sql`UPDATE releases SET sha256 = ${'e'.repeat(64)} WHERE id = ${id}`,
      ).rejects.toThrow(/a signed release does not change/);
      await expect(
        asApp(db.sql, (tx) => tx`DELETE FROM releases WHERE id = ${id}`),
      ).rejects.toThrow(/permission denied/);
    });
  });

  describe('activation and play (plan 8.2, 8.5)', () => {
    it('uses 8-letter consonant user codes, one pending activation per code', async () => {
      const [game] = await db.sql<{ id: string }[]>`SELECT id FROM games WHERE slug = 'horror'`;
      const code = (userCode: string) => db.sql`
        INSERT INTO device_codes (user_code, device_code_hash, game_id, install_id, platform, device_name, expires_at)
        VALUES (${userCode}, ${randomUUID().replaceAll('-', '').padEnd(64, '0')}, ${game?.id ?? ''}, ${randomUUID()},
          'windows', 'Living room PC', now() + interval '15 minutes')
      `;
      await code('WDJBMJHT');
      await expect(code('WDJBMJHT')).rejects.toThrow(/device_codes_pending_user_code/);
      for (const bad of ['WDJB0JHT', 'WDJBAJHT', 'WDJBMJH', 'wdjbmjht']) {
        await expect(code(bad)).rejects.toThrow(/device_codes_user_code_check/);
      }
    });

    it('counts playtime once per licence across overlapping sessions', async () => {
      const f = await seedPaidOrder(db.sql, 'play_once', { referred: false });
      const [ent] = await db.sql<{ id: string }[]>`
        INSERT INTO entitlements (user_id, game_id, kind, order_id, status)
        SELECT o.buyer_user_id, o.game_id, 'purchase', o.id, 'active' FROM orders o WHERE o.id = ${f.orderId}
        RETURNING id
      `;
      const session = (covered: string) => db.sql`
        INSERT INTO play_sessions (session_id, entitlement_id, install_id, version, platform, covered, started_at)
        VALUES (${randomUUID()}, ${ent?.id ?? ''}, ${randomUUID()}, '1.0.0', 'windows', ${covered}::int4multirange, now())
      `;
      // Minutes 100-160 on one device and 130-190 on another: 90 distinct minutes, not 120.
      await session('{[100,160)}');
      await session('{[130,190)}');
      const [row] = await db.sql<{ minutes: number }[]>`
        SELECT sum(upper(r) - lower(r))::int AS minutes
        FROM (SELECT unnest(range_agg(covered)) AS r FROM play_sessions WHERE entitlement_id = ${ent?.id ?? ''}) u
      `;
      expect(row?.minutes).toBe(90);
    });

    it('keeps game events and crash reports as they arrived', async () => {
      const f = await seedPaidOrder(db.sql, 'events', { referred: false });
      const [ent] = await db.sql<{ id: string }[]>`
        INSERT INTO entitlements (user_id, game_id, kind, order_id, status)
        SELECT o.buyer_user_id, o.game_id, 'purchase', o.id, 'active' FROM orders o WHERE o.id = ${f.orderId}
        RETURNING id
      `;
      const eventId = randomUUID();
      await asApp(db.sql, async (tx) => {
        await tx`
          INSERT INTO game_events (event_id, entitlement_id, type, chapter_id, occurred_at)
          VALUES (${eventId}, ${ent?.id ?? ''}, 'chapter_completed', 'ch1', now())
        `;
        await expect(
          tx`INSERT INTO game_events (event_id, entitlement_id, type, occurred_at) VALUES (${eventId}, ${ent?.id ?? ''}, 'checkpoint', now())`,
        ).rejects.toThrow(/game_events_pkey/);
      });
      await expect(asApp(db.sql, (tx) => tx`UPDATE game_events SET type = 'x'`)).rejects.toThrow(
        /permission denied/,
      );
      await expect(asApp(db.sql, (tx) => tx`DELETE FROM crash_reports`)).rejects.toThrow(
        /permission denied/,
      );
    });
  });
});
