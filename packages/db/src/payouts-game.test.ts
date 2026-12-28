import { randomUUID } from 'node:crypto';

import type postgres from 'postgres';
import { describe, expect, it } from 'vitest';

import { insertEntryGroup } from './ledger';
import {
  asApp,
  type PaidOrderFixture,
  payOut,
  seedPaidOrder,
  useMigratedDatabase,
} from './test-helpers';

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
      INSERT INTO payout_profiles (creator_id, version, bank_details_encrypted, ending_encrypted, key_version,
        account_hmac, details_hmac, account_end_hmac, hmac_key_version, payout_name, country, verified_at, sanctions_checked_at)
      VALUES (${creatorId}, 1, ${Buffer.alloc(48, 9)}, ${Buffer.alloc(32, 9)}, 1, ${'a'.repeat(64)}, ${'a'.repeat(64)}, ${'a'.repeat(64)}, 1, 'Maya Streamer', 'SE', now(), now())
      RETURNING id
    `;
    return row?.id ?? '';
  }

  /** Runs `body` as the application, in a transaction that commits. */
  const asAppCommitted = (body: (tx: postgres.TransactionSql) => Promise<unknown>) =>
    db.sql.begin(async (tx) => {
      await tx`SET LOCAL ROLE sp_app`;
      await body(tx);
    });

  async function founder(name: string): Promise<string> {
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${`${name}@group.test`}, ${`${name}@group.test`})
      RETURNING id
    `;
    await db.sql`INSERT INTO founders (user_id) VALUES (${row?.id ?? ''})`;
    return row?.id ?? '';
  }

  /** Approves, exports and then marks the batch's single payout paid or failed. */
  async function settle(
    batchId: string,
    payoutId: string,
    outcome: 'paid' | 'failed',
  ): Promise<void> {
    const f = await founder(`settle_${payoutId.slice(-8)}`);
    await db.sql`UPDATE payout_batches SET status = 'approved', approved_by = ${f}, approved_at = now() WHERE id = ${batchId}`;
    await db.sql.begin(async (tx) => {
      await tx`UPDATE payouts SET status = 'exported', exported_at = now(), left_at = now() WHERE id = ${payoutId}`;
      await tx`UPDATE payout_batches SET status = 'exported', exported_at = now(), provider = 'bank_file', file_format = 'csv-1', provider_reference = ${`1:${'b'.repeat(64)}`} WHERE id = ${batchId}`;
    });
    if (outcome === 'paid') {
      await db.sql`UPDATE payouts SET status = 'paid', paid_at = now(), bank_reference = 'REF' WHERE id = ${payoutId}`;
    } else {
      await db.sql.begin(async (tx) => {
        await tx`UPDATE payouts SET status = 'failed', failure = 'returned', failed_at = now(), failure_reason = 'account closed' WHERE id = ${payoutId}`;
        await tx`UPDATE payout_items SET released_at = now() WHERE payout_id = ${payoutId}`;
      });
    }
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
      // Items are released only when the transfer failed.
      await expect(
        db.sql`UPDATE payout_items SET released_at = now() WHERE payout_id = ${first}`,
      ).rejects.toThrow(/released only when its payout failed/);
      // A failed transfer releases its items, and the line can be paid in a later batch (7.3).
      await settle(march, first, 'failed');
      await payout(db.sql, april, f.creatorId, profileId, 762, [lineId]);
      await expect(
        db.sql`UPDATE payout_items SET released_at = NULL WHERE payout_id = ${first}`,
      ).rejects.toThrow(/only ever released, once/);
    });

    it("pays only the payee's own lines, netted to the payout's amount, never a negative amount", async () => {
      const { f, lineId } = await commissionLine('pay_net');
      const other = await commissionLine('pay_other');
      const profileId = await profile(f.creatorId);
      const otherProfile = await profile(other.f.creatorId);
      const may = await batch('2027-05-01');
      // Another creator's bank details are never used for this payee.
      await expect(payout(db.sql, may, f.creatorId, otherProfile, 762, [lineId])).rejects.toThrow(
        /payouts_profile_of_payee/,
      );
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

    it('moves batches and payouts only forward, approved by a founder, with the file hash and reference', async () => {
      const { f, lineId } = await commissionLine('pay_forward');
      const profileId = await profile(f.creatorId);
      const june = await batch('2027-06-01');
      const id = await payout(db.sql, june, f.creatorId, profileId, 762, [lineId]);
      const [nobody] = await db.sql<{ id: string }[]>`
        INSERT INTO users (email, email_normalized) VALUES ('pf@x.test', 'pf@x.test') RETURNING id
      `;
      const founderId = await founder('pf_founder');
      await expect(
        db.sql`UPDATE payout_batches SET status = 'approved', approved_by = ${nobody?.id ?? ''}, approved_at = now() WHERE id = ${june}`,
      ).rejects.toThrow(/only a founder approves a payout batch/);
      // A payout is not exported, paid or failed before its batch allows it.
      await expect(
        db.sql`UPDATE payouts SET status = 'exported', exported_at = now() WHERE id = ${id}`,
      ).rejects.toThrow(/exported only from an approved batch/);
      await db.sql`UPDATE payout_batches SET status = 'approved', approved_by = ${founderId}, approved_at = now() WHERE id = ${june}`;
      // Nothing joins a batch once a founder approved it.
      const late = await commissionLine('pay_late');
      await expect(
        payout(db.sql, june, late.f.creatorId, await profile(late.f.creatorId), 762, [late.lineId]),
      ).rejects.toThrow(/added only to a draft batch/);
      await expect(
        db.sql`UPDATE payout_batches SET status = 'exported', exported_at = now(), provider = 'bank_file', file_format = 'csv-1', provider_reference = ${`1:${'b'.repeat(64)}`} WHERE id = ${june}`,
      ).rejects.toThrow(/every payout of a batch is exported with it/);
      await db.sql`UPDATE payouts SET status = 'exported', exported_at = now() WHERE id = ${id}`;
      await expect(
        db.sql`UPDATE payouts SET status = 'paid', paid_at = now(), bank_reference = 'REF1' WHERE id = ${id}`,
      ).rejects.toThrow(/marked paid or failed only in an exported batch/);
      await db.sql`UPDATE payout_batches SET status = 'exported', exported_at = now(), provider = 'bank_file', file_format = 'csv-1', provider_reference = ${`1:${'b'.repeat(64)}`} WHERE id = ${june}`;
      await expect(
        db.sql`UPDATE payout_batches SET status = 'closed', closed_at = now() WHERE id = ${june}`,
      ).rejects.toThrow(/closes once every payout is paid or failed/);
      // The bank pays and returns only what went to it, which it has not before somebody took the file.
      await expect(
        db.sql`UPDATE payouts SET status = 'paid', paid_at = now(), bank_reference = 'REF1' WHERE id = ${id}`,
      ).rejects.toThrow(/payouts_paid/);
      await expect(
        db.sql`UPDATE payouts SET status = 'failed', failure = 'returned', failed_at = now(), failure_reason = 'x' WHERE id = ${id}`,
      ).rejects.toThrow(/payouts_returned/);
      await db.sql`UPDATE payouts SET left_at = now() WHERE id = ${id}`;
      await expect(db.sql`UPDATE payouts SET left_at = NULL WHERE id = ${id}`).rejects.toThrow(
        /written once/,
      );
      // Paid needs its date and the bank's reference.
      await expect(db.sql`UPDATE payouts SET status = 'paid' WHERE id = ${id}`).rejects.toThrow(
        /payouts_paid/,
      );
      await db.sql`UPDATE payouts SET status = 'paid', paid_at = now(), bank_reference = 'REF1' WHERE id = ${id}`;
      await db.sql`UPDATE payout_batches SET status = 'closed', closed_at = now() WHERE id = ${june}`;
      await expect(
        db.sql`UPDATE payout_batches SET status = 'exported', closed_at = NULL WHERE id = ${june}`,
      ).rejects.toThrow(/only moves forward/);
      await expect(db.sql`UPDATE payouts SET amount_cents = 1 WHERE id = ${id}`).rejects.toThrow(
        /keeps its batch, payee, profile and amount/,
      );
      // A paid payout's lines are never released.
      await expect(
        db.sql`UPDATE payout_items SET released_at = now() WHERE payout_id = ${id}`,
      ).rejects.toThrow(/released only when its payout failed/);
    });

    it('takes a failed payout for paid after all, whole and with its lines, if its transfer had left', async () => {
      const { f, lineId } = await commissionLine('pay_after_all');
      const profileId = await profile(f.creatorId);
      const august = await batch('2028-08-01');
      const id = await payout(db.sql, august, f.creatorId, profileId, 762, [lineId]);
      await settle(august, id, 'failed');
      const paid = (sql: postgres.Sql | postgres.TransactionSql, of = id) => sql`
        UPDATE payouts SET status = 'paid', paid_at = now(), bank_reference = 'REF2', failed_at = NULL,
          failure = NULL, failure_reason = NULL
        WHERE id = ${of}
      `;
      const again = (sql: postgres.Sql | postgres.TransactionSql) =>
        sql`UPDATE payout_items SET released_at = NULL WHERE payout_id = ${id}`;
      // Not one without the other, nor with something left of the mark.
      await expect(again(db.sql)).rejects.toThrow(/only ever released, once/);
      await expect(paid(db.sql)).rejects.toThrow(/released lines but did not fail/);
      await expect(
        db.sql`UPDATE payouts SET status = 'paid', paid_at = now(), bank_reference = 'X' WHERE id = ${id}`,
      ).rejects.toThrow(/payouts_/);
      await expect(
        db.sql`UPDATE payouts SET failure_reason = 'something else' WHERE id = ${id}`,
      ).rejects.toThrow(/written once/);
      // Nor while another payout has its lines.
      const september = await batch('2028-09-01');
      const other = await payout(db.sql, september, f.creatorId, profileId, 762, [lineId]);
      const both = () =>
        asAppCommitted(async (tx) => {
          await paid(tx);
          await again(tx);
        });
      await expect(both()).rejects.toThrow(/payout_items_one_open_per_line/);
      await db.sql`DELETE FROM payouts WHERE id = ${other}`;
      await both();
      const [row] = await db.sql`
        SELECT status, bank_reference AS reference, (
          SELECT count(*)::int FROM payout_items i WHERE i.payout_id = p.id AND i.released_at IS NULL
        ) AS lines FROM payouts p WHERE id = ${id}
      `;
      expect(row).toEqual({ status: 'paid', reference: 'REF2', lines: 1 });

      // Somebody who was taken out before the bank had the file cannot have been paid by it.
      const out = await commissionLine('pay_never_left');
      const october = await batch('2028-10-01');
      const theirs = await profile(out.f.creatorId);
      const never = await payout(db.sql, october, out.f.creatorId, theirs, 762, [out.lineId]);
      const by = await founder('never_left');
      await db.sql`UPDATE payout_batches SET status = 'approved', approved_by = ${by}, approved_at = now() WHERE id = ${october}`;
      await db.sql.begin(async (tx) => {
        await tx`UPDATE payouts SET status = 'failed', failure = 'not_sent', failed_at = now(), failure_reason = 'x' WHERE id = ${never}`;
        await tx`UPDATE payout_items SET released_at = now() WHERE payout_id = ${never}`;
      });
      await expect(paid(db.sql, never)).rejects.toThrow(/payouts_/);
    });

    it('starts payouts and items in their first state, on current verified bank details', async () => {
      const { f, lineId } = await commissionLine('pay_start');
      const profileId = await profile(f.creatorId);
      const july = await batch('2027-07-01');
      await expect(
        db.sql`
          INSERT INTO payouts (batch_id, creator_id, payout_profile_id, amount_cents, status, paid_at, bank_reference)
          VALUES (${july}, ${f.creatorId}, ${profileId}, 762, 'paid', now(), 'X')
        `,
      ).rejects.toThrow(/a payout starts as included/);
      await expect(
        db.sql.begin(async (tx) => {
          const [row] = await tx<{ id: string }[]>`
            INSERT INTO payouts (batch_id, creator_id, payout_profile_id, amount_cents)
            VALUES (${july}, ${f.creatorId}, ${profileId}, 762) RETURNING id
          `;
          await tx`INSERT INTO payout_items (payout_id, ledger_entry_id, released_at) VALUES (${row?.id ?? ''}, ${lineId}, now())`;
        }),
      ).rejects.toThrow(/a payout item is added unreleased/);
      // A newer version of the bank details replaces the old one; an unscreened version is not paid.
      await db.sql`
        INSERT INTO payout_profiles (creator_id, version, bank_details_encrypted, ending_encrypted, key_version,
          account_hmac, details_hmac, account_end_hmac, hmac_key_version, payout_name, country)
        VALUES (${f.creatorId}, 2, ${Buffer.alloc(48, 3)}, ${Buffer.alloc(32, 3)}, 1, ${'9'.repeat(64)}, ${'9'.repeat(64)}, ${'9'.repeat(64)}, 1, 'Maya Streamer', 'SE')
      `;
      await expect(payout(db.sql, july, f.creatorId, profileId, 762, [lineId])).rejects.toThrow(
        /current, verified and screened bank details/,
      );
    });

    it("lets the company absorb only a paid referral share's reversal (T23)", async () => {
      const f = await seedPaidOrder(db.sql, 'pay_t23');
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
            {
              accountType: 'creator',
              accountId: f.referrerId,
              line: 'referral',
              amountCents: 127n,
              availableAt,
              sourceIndex: 0,
            },
            { accountType: 'platform', line: 'platform_share', amountCents: 0n, availableAt },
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
      const refundLines = (absorbed: boolean) =>
        sale.entries.map((e) => ({
          accountType:
            absorbed && e.line === 'referral' ? ('company_cost' as const) : e.accountType,
          ...((absorbed && e.line === 'referral') || e.accountId === null
            ? {}
            : { accountId: e.accountId }),
          line:
            e.line === 'referral'
              ? absorbed
                ? ('referrer_absorbed' as const)
                : ('referral_reversal' as const)
              : ('reversal' as const),
          amountCents: -e.amountCents,
          availableAt,
          reversesEntryId: e.id,
        }));
      const refund = (absorbed: boolean) =>
        db.sql.begin((tx) =>
          insertEntryGroup(tx, {
            key: 'refund:re_t23',
            kind: 'refund',
            orderId: f.orderId,
            lines: refundLines(absorbed),
          }),
        );
      // Not paid yet: the reversal comes off the referrer's own held line, not the company.
      await expect(refund(true)).rejects.toThrow(/not paid: reverse it on the referrer's account/);
      // Once paid, the referrer is never debited: the company absorbs it.
      await payOut(db.sql, f.referrerId, [sale.entries[1]?.id ?? '']);
      await expect(refund(false)).rejects.toThrow(/the company absorbs its reversal/);
      expect((await refund(true)).created).toBe(true);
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
        db.sql`INSERT INTO payout_profiles (creator_id, version, bank_details_encrypted, ending_encrypted, key_version,
          account_hmac, details_hmac, account_end_hmac, hmac_key_version, payout_name, country)
          VALUES (${f.creatorId}, 2, ${Buffer.alloc(48, 9)}, ${Buffer.alloc(32, 9)}, 1, 'not-a-hash', ${'9'.repeat(64)}, ${'9'.repeat(64)}, 1, 'Maya', 'SE')`,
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

    it('adds a release unverified and unpublished', async () => {
      const [game] = await db.sql<{ id: string }[]>`SELECT id FROM games WHERE slug = 'horror'`;
      await expect(
        db.sql`
          INSERT INTO releases (game_id, platform, channel, version, manifest_seq, required, min_supported,
            size_bytes, sha256, object_key, manifest, signature, key_id, hash_verified_at, published_at)
          VALUES (${game?.id ?? ''}, 'macos', 'stable', '1.0.0', 1, false, '1.0.0', 1, ${'d'.repeat(64)},
            'builds/x.zip', ${Buffer.from('{}')}, ${Buffer.from('s')}, 'release-2027-1', now(), now())
        `,
      ).rejects.toThrow(/a release is added unverified/);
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
      // Minutes 0-60 on one device and 30-90 on another (from minute 29,600,000): 90 distinct, not 120.
      await session('{[29600000,29600060)}');
      await session('{[29600030,29600090)}');
      const [row] = await db.sql<{ minutes: number }[]>`
        SELECT sum(upper(r) - lower(r))::int AS minutes
        FROM (SELECT unnest(range_agg(covered)) AS r FROM play_sessions WHERE entitlement_id = ${ent?.id ?? ''}) u
      `;
      expect(row?.minutes).toBe(90);
    });

    it('moves device codes only forward and approves them only before they expire', async () => {
      const [game] = await db.sql<{ id: string }[]>`SELECT id FROM games WHERE slug = 'horror'`;
      const [user] = await db.sql<{ id: string }[]>`
        INSERT INTO users (email, email_normalized) VALUES ('dc@b.test', 'dc@b.test') RETURNING id
      `;
      const [licence] = await db.sql<{ id: string }[]>`
        INSERT INTO entitlements (user_id, game_id, kind)
        VALUES (${user?.id ?? ''}, ${game?.id ?? ''}, 'review') RETURNING id
      `;
      const code = async (userCode: string, expires: string) => {
        const [row] = await db.sql<{ id: string }[]>`
          INSERT INTO device_codes (user_code, device_code_hash, game_id, install_id, platform, device_name, expires_at)
          VALUES (${userCode}, ${randomUUID().replaceAll('-', '').padEnd(64, '1')}, ${game?.id ?? ''}, ${randomUUID()},
            'windows', 'PC', now() + ${expires}::interval)
          RETURNING id
        `;
        return row?.id ?? '';
      };
      const approve = (id: string) =>
        db.sql`UPDATE device_codes SET status = 'approved', approved_by = ${user?.id ?? ''}, approved_at = now(), entitlement_id = ${licence?.id ?? ''} WHERE id = ${id}`;
      const live = await code('BCDFGHJK', '15 minutes');
      await approve(live);
      await db.sql`UPDATE device_codes SET status = 'consumed' WHERE id = ${live}`;
      await expect(
        db.sql`UPDATE device_codes SET status = 'approved' WHERE id = ${live}`,
      ).rejects.toThrow(/cannot go from consumed to approved/);
      await expect(
        db.sql`UPDATE device_codes SET device_code_hash = ${'2'.repeat(64)} WHERE id = ${live}`,
      ).rejects.toThrow(/keeps what it was issued for/);
      const stale = await code('LMNPQRST', '1 second');
      await db.sql`SELECT pg_sleep(1.1)`;
      await expect(approve(stale)).rejects.toThrow(/the device code has expired/);
      await expect(
        db.sql`
          INSERT INTO device_codes (user_code, device_code_hash, game_id, install_id, platform, device_name, expires_at, status, approved_by, approved_at, entitlement_id)
          VALUES ('VWXZBCDF', ${'3'.repeat(64)}, ${game?.id ?? ''}, ${randomUUID()}, 'windows', 'PC', now() + interval '1 hour', 'approved', ${user?.id ?? ''}, now(), ${licence?.id ?? ''})
        `,
      ).rejects.toThrow(/a device code starts pending/);
    });

    it('issues licence tokens only for an active entitlement, and revokes them for good', async () => {
      const f = await seedPaidOrder(db.sql, 'tokens', { referred: false });
      const [ent] = await db.sql<{ id: string }[]>`
        INSERT INTO entitlements (user_id, game_id, kind, order_id, status)
        SELECT o.buyer_user_id, o.game_id, 'purchase', o.id, 'active' FROM orders o WHERE o.id = ${f.orderId}
        RETURNING id
      `;
      const jti = randomUUID();
      await db.sql`
        INSERT INTO licence_tokens (jti, kid, entitlement_id, install_id, expires_at)
        VALUES (${jti}, 'licence-2027-1', ${ent?.id ?? ''}, ${randomUUID()}, now() + interval '30 days')
      `;
      await asApp(
        db.sql,
        (tx) => tx`UPDATE licence_tokens SET revoked_at = now() WHERE jti = ${jti}`,
      );
      await db.sql`UPDATE licence_tokens SET revoked_at = now() WHERE jti = ${jti}`;
      await expect(
        db.sql`UPDATE licence_tokens SET revoked_at = NULL WHERE jti = ${jti}`,
      ).rejects.toThrow(/only gets revoked, once/);
      await expect(
        asApp(
          db.sql,
          (tx) =>
            tx`UPDATE licence_tokens SET expires_at = now() + interval '10 years' WHERE jti = ${jti}`,
        ),
      ).rejects.toThrow(/permission denied/);
      await db.sql`UPDATE entitlements SET status = 'revoked', revoked_at = now() WHERE id = ${ent?.id ?? ''}`;
      await expect(
        db.sql`
          INSERT INTO licence_tokens (jti, kid, entitlement_id, install_id, expires_at)
          VALUES (${randomUUID()}, 'licence-2027-1', ${ent?.id ?? ''}, ${randomUUID()}, now() + interval '30 days')
        `,
      ).rejects.toThrow(/only for an active entitlement/);
    });

    it('keeps play sessions growing, within real minute bounds', async () => {
      const f = await seedPaidOrder(db.sql, 'grow', { referred: false });
      const [ent] = await db.sql<{ id: string }[]>`
        INSERT INTO entitlements (user_id, game_id, kind, order_id, status)
        SELECT o.buyer_user_id, o.game_id, 'purchase', o.id, 'active' FROM orders o WHERE o.id = ${f.orderId}
        RETURNING id
      `;
      const sessionId = randomUUID();
      const insert = (id: string, covered: string) => db.sql`
        INSERT INTO play_sessions (session_id, entitlement_id, install_id, version, platform, covered, started_at)
        VALUES (${id}, ${ent?.id ?? ''}, ${randomUUID()}, '1.0.0', 'windows', ${covered}::int4multirange, now())
      `;
      for (const bad of ['{[29600000,)}', '{(,29600000)}', '{[-5,5)}', '{[100,160)}']) {
        await expect(insert(randomUUID(), bad)).rejects.toThrow(/play_sessions_covered_check/);
      }
      await insert(sessionId, '{[29600000,29600060)}');
      await asApp(
        db.sql,
        (tx) =>
          tx`UPDATE play_sessions SET covered = covered + '{[29600060,29600061)}'::int4multirange, last_seq = 61 WHERE session_id = ${sessionId}`,
      );
      await expect(
        db.sql`UPDATE play_sessions SET covered = '{}' WHERE session_id = ${sessionId}`,
      ).rejects.toThrow(/only gains minutes, and ends once/);
      await expect(
        asApp(
          db.sql,
          (tx) =>
            tx`UPDATE play_sessions SET entitlement_id = ${randomUUID()} WHERE session_id = ${sessionId}`,
        ),
      ).rejects.toThrow(/permission denied/);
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
      await expect(
        asApp(db.sql, (tx) => tx`UPDATE crash_reports SET log_object_key = 'x'`),
      ).rejects.toThrow(/permission denied/);
    });
  });
});
