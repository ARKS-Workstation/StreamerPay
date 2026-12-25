import type postgres from 'postgres';
import { describe, expect, it } from 'vitest';

import { insertEntryGroup, type NewLedgerLine, type StoredLedgerLine } from './ledger';
import {
  asApp,
  type PaidOrderFixture,
  payOut,
  recordReferralVoid,
  seedCreator,
  seedPaidOrder,
  useMigratedDatabase,
} from './test-helpers';

/** Creates a recruit's account and its invite-link referral in one transaction, as sign-up does. */
async function signUpReferred(
  sql: postgres.Sql,
  handle: string,
  referrerId: string,
): Promise<string> {
  return sql.begin(async (tx) => {
    const { creatorId } = await seedCreator(tx, handle);
    await tx`
      INSERT INTO referrals (referred_creator_id, referrer_creator_id, captured_via)
      VALUES (${creatorId}, ${referrerId}, 'invite_link')
    `;
    return creatorId;
  });
}

describe('referrals, voids and the audit log (plan 4.1, 4.2, T48, P33)', () => {
  const db = useMigratedDatabase();

  describe('referrals', () => {
    it('AT-22 a referral is rejected when the referrer is the recruit, or signed up after the recruit', async () => {
      const { creatorId: early } = await seedCreator(db.sql, 'at22_early');
      // The recruit referring themself.
      await expect(
        db.sql.begin(async (tx) => {
          const { creatorId } = await seedCreator(tx, 'at22_self');
          await tx`
            INSERT INTO referrals (referred_creator_id, referrer_creator_id, captured_via)
            VALUES (${creatorId}, ${creatorId}, 'invite_link')
          `;
        }),
      ).rejects.toThrow(/a streamer cannot refer themself/);
      // A referrer who signed up after the recruit.
      await expect(
        db.sql.begin(async (tx) => {
          const { creatorId: late } = await seedCreator(tx, 'at22_late');
          await tx`
            INSERT INTO referrals (referred_creator_id, referrer_creator_id, captured_via)
            VALUES (${early}, ${late}, 'correction')
          `;
        }),
      ).rejects.toThrow(/a referrer signs up before the streamer they refer/);
      // The same pair the right way round is accepted.
      const recruit = await signUpReferred(db.sql, 'at22_recruit', early);
      const [row] = await db.sql<{ referrer_creator_id: string }[]>`
        SELECT referrer_creator_id FROM referrals WHERE referred_creator_id = ${recruit}
      `;
      expect(row?.referrer_creator_id).toBe(early);
    });

    it('AT-22 a referral cycle is impossible', async () => {
      const { creatorId: a } = await seedCreator(db.sql, 'cycle_a');
      const b = await signUpReferred(db.sql, 'cycle_b', a);
      // a was referred by b: b signed up after a, so it is refused.
      await expect(
        db.sql`
          INSERT INTO referrals (referred_creator_id, referrer_creator_id, captured_via)
          VALUES (${a}, ${b}, 'correction')
        `,
      ).rejects.toThrow(/a referrer signs up before the streamer they refer/);
    });

    it('AT-21 the application role cannot update or delete a referral', async () => {
      const { creatorId: referrer } = await seedCreator(db.sql, 'at21_ref');
      const { creatorId: other } = await seedCreator(db.sql, 'at21_other');
      const recruit = await signUpReferred(db.sql, 'at21_recruit', referrer);
      await expect(
        asApp(
          db.sql,
          (tx) =>
            tx`UPDATE referrals SET referrer_creator_id = ${other} WHERE referred_creator_id = ${recruit}`,
        ),
      ).rejects.toThrow(/permission denied/);
      await expect(
        asApp(db.sql, (tx) => tx`DELETE FROM referrals WHERE referred_creator_id = ${recruit}`),
      ).rejects.toThrow(/permission denied/);
      // Nobody removes a referral, not even the owner or the superuser.
      await expect(
        db.sql`DELETE FROM referrals WHERE referred_creator_id = ${recruit}`,
      ).rejects.toThrow(/referrals is append-only: DELETE is not allowed/);
      await expect(db.sql`TRUNCATE referrals CASCADE`).rejects.toThrow(/append-only/);
    });

    it('keeps one referrer per streamer, ever', async () => {
      const { creatorId: first } = await seedCreator(db.sql, 'one_first');
      const { creatorId: second } = await seedCreator(db.sql, 'one_second');
      await expect(
        db.sql.begin(async (tx) => {
          const { creatorId } = await seedCreator(tx, 'one_recruit');
          for (const referrer of [first, second]) {
            await tx`
              INSERT INTO referrals (referred_creator_id, referrer_creator_id, captured_via)
              VALUES (${creatorId}, ${referrer}, 'invite_link')
            `;
          }
        }),
      ).rejects.toThrow(/referrals_pkey/);
    });

    it('lets the application write an invite-link referral only when the recruit signs up', async () => {
      const { creatorId: referrer } = await seedCreator(db.sql, 'signup_ref');
      // At sign-up, as the application.
      await asApp(db.sql, async (tx) => {
        const { creatorId } = await seedCreator(tx, 'signup_new');
        await tx`
          INSERT INTO referrals (referred_creator_id, referrer_creator_id, captured_via)
          VALUES (${creatorId}, ${referrer}, 'invite_link')
        `;
      });
      // An already-registered streamer cannot be referred (plan 12.1).
      const { creatorId: existing } = await seedCreator(db.sql, 'signup_old');
      await expect(
        asApp(
          db.sql,
          (tx) => tx`
            INSERT INTO referrals (referred_creator_id, referrer_creator_id, captured_via)
            VALUES (${existing}, ${referrer}, 'invite_link')
          `,
        ),
      ).rejects.toThrow(/an invite-link referral is written when the recruit's account is created/);
    });

    it('lets only the referrer change, with a correction reason and time', async () => {
      const { creatorId: referrer } = await seedCreator(db.sql, 'fix_ref');
      const { creatorId: other } = await seedCreator(db.sql, 'fix_other');
      const recruit = await signUpReferred(db.sql, 'fix_recruit', referrer);
      const asOwner = (statement: (tx: postgres.TransactionSql) => Promise<unknown>) =>
        db.sql.begin(async (tx) => {
          await tx`SET LOCAL ROLE sp_migrator`;
          await statement(tx);
        });
      await expect(
        asOwner(
          (tx) =>
            tx`UPDATE referrals SET captured_via = 'correction' WHERE referred_creator_id = ${recruit}`,
        ),
      ).rejects.toThrow(/only a correction changes the referrer/);
      await expect(
        asOwner(
          (tx) =>
            tx`UPDATE referrals SET referrer_creator_id = ${other} WHERE referred_creator_id = ${recruit}`,
        ),
      ).rejects.toThrow(/a new referrer is a correction, recorded with its time and reason/);
      await asOwner(
        (tx) => tx`
          UPDATE referrals
          SET referrer_creator_id = ${other}, corrected_at = now(), correction_reason = 'wrong link'
          WHERE referred_creator_id = ${recruit}
        `,
      );
    });
  });

  describe('referral voids (P33)', () => {
    it('are written only by the definer path, once per referral, and never changed', async () => {
      const { creatorId: referrer } = await seedCreator(db.sql, 'void_ref');
      const recruit = await signUpReferred(db.sql, 'void_recruit', referrer);
      const [founder] = await db.sql<{ id: string }[]>`
        INSERT INTO users (email, email_normalized) VALUES ('founder@group.test', 'founder@group.test')
        RETURNING id
      `;
      const insertVoid = (tx: postgres.TransactionSql | postgres.Sql) => tx`
        INSERT INTO referral_voids (referred_creator_id, reason, confirmed_by)
        VALUES (${recruit}, 'same bank account', ${founder?.id ?? ''})
      `;
      await expect(asApp(db.sql, insertVoid)).rejects.toThrow(/permission denied/);
      await insertVoid(db.sql);
      await expect(insertVoid(db.sql)).rejects.toThrow(/referral_voids_pkey/);
      await expect(db.sql`UPDATE referral_voids SET reason = 'changed'`).rejects.toThrow(
        /append-only/,
      );
      await expect(db.sql`DELETE FROM referral_voids`).rejects.toThrow(/append-only/);
      await expect(db.sql`TRUNCATE referral_voids`).rejects.toThrow(/append-only/);
      await expect(
        asApp(db.sql, (tx) => tx`SELECT count(*) FROM referral_voids`),
      ).resolves.toBeDefined();
      // A void needs a referral.
      const { creatorId: unreferred } = await seedCreator(db.sql, 'void_none');
      await expect(
        db.sql`
          INSERT INTO referral_voids (referred_creator_id, reason, confirmed_by)
          VALUES (${unreferred}, 'x', ${founder?.id ?? ''})
        `,
      ).rejects.toThrow(/referral_voids_referred_creator_id_fkey/);
    });
  });

  describe('the audit log', () => {
    it('lets the application add and read entries, and nobody change one', async () => {
      await asApp(db.sql, async (tx) => {
        await tx`
          INSERT INTO audit_log (actor, action, entity, before, after, reason)
          VALUES ('founder:0190a1b2-0000-7000-8000-000000000000', 'variant.approve',
            'referral:0190a1b2-0000-7000-8000-000000000001', ${tx.json({ referrer: 'a' })},
            ${tx.json({ referrer: 'b' })}, 'wrong link')
        `;
        const rows = await tx`SELECT * FROM audit_log`;
        expect(rows).toHaveLength(1);
      });
      await db.sql`
        INSERT INTO audit_log (actor, action, entity) VALUES ('system:clearing', 'hold.place', 'order:1')
      `;
      await expect(asApp(db.sql, (tx) => tx`UPDATE audit_log SET reason = 'x'`)).rejects.toThrow(
        /permission denied/,
      );
      await expect(asApp(db.sql, (tx) => tx`DELETE FROM audit_log`)).rejects.toThrow(
        /permission denied/,
      );
      await expect(db.sql`UPDATE audit_log SET reason = 'x'`).rejects.toThrow(/append-only/);
      await expect(db.sql`DELETE FROM audit_log`).rejects.toThrow(/append-only/);
      await expect(db.sql`TRUNCATE audit_log`).rejects.toThrow(/append-only/);
    });

    it('names who acted and on what', async () => {
      for (const [actor, entity] of [
        ['someone', 'order:1'],
        ['founder:x', 'order'],
      ] as const) {
        await expect(
          db.sql`INSERT INTO audit_log (actor, action, entity) VALUES (${actor}, 'x.y', ${entity})`,
        ).rejects.toThrow(/audit_log_(actor|entity)_check/);
      }
    });
  });

  describe('referral lines follow the referrals table (plan 5.2 step 8, 5.7)', () => {
    const availableAt = new Date(Date.now() + 14 * 86_400_000);
    const lines = (f: PaidOrderFixture, referrerId: string | null): NewLedgerLine[] => [
      {
        accountType: 'creator',
        accountId: f.creatorId,
        line: 'commission',
        amountCents: 762n,
        availableAt,
      },
      ...(referrerId === null
        ? []
        : [
            {
              accountType: 'creator' as const,
              accountId: referrerId,
              line: 'referral' as const,
              amountCents: 127n,
              availableAt,
              sourceIndex: 0,
            },
          ]),
      {
        accountType: 'platform',
        line: 'platform_share',
        amountCents: referrerId === null ? 127n : 0n,
        availableAt,
      },
      {
        accountType: 'publisher',
        accountId: f.publisherId,
        line: 'publisher_share',
        amountCents: 1651n,
        availableAt,
      },
    ];
    const postSale = (f: PaidOrderFixture, referrerId: string | null) =>
      db.sql.begin((tx) =>
        insertEntryGroup(tx, {
          key: `alloc:${f.orderId}`,
          kind: 'sale',
          orderId: f.orderId,
          lines: lines(f, referrerId),
        }),
      );

    it("pays a referred streamer's referrer, and only them", async () => {
      const f = await seedPaidOrder(db.sql, 'refpaid');
      await expect(postSale(f, null)).rejects.toThrow(
        /pays the referral share to the streamer's referrer/,
      );
      const { creatorId: stranger } = await seedCreator(db.sql, 'refstranger');
      await expect(postSale(f, stranger)).rejects.toThrow(
        /pays the referral share to the streamer's referrer/,
      );
      expect((await postSale(f, f.referrerId)).created).toBe(true);
    });

    it("pays no referral on an unreferred streamer's sale", async () => {
      const f = await seedPaidOrder(db.sql, 'refnone', { referred: false });
      await expect(postSale(f, f.referrerId)).rejects.toThrow(
        /pays the referral share to the streamer's referrer/,
      );
      expect((await postSale(f, null)).created).toBe(true);
    });

    it('pays an inviter who closed their account for the checkouts before that, and no later ones', async () => {
      const before = await seedPaidOrder(db.sql, 'refclosed');
      const after = await seedPaidOrder(db.sql, 'refclosed_late', { codeOf: before });
      const closedAt = new Date(Date.now() + 60_000);
      await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${before.referrerId}`;
      await db.sql`
        INSERT INTO creator_closures (creator_id, closed_at, cause)
        VALUES (${before.referrerId}, ${closedAt}, 'asked')
      `;
      await db.sql`UPDATE orders SET created_at = ${closedAt} WHERE id = ${after.orderId}`;
      await expect(postSale(after, before.referrerId)).rejects.toThrow(
        /only while the referral counts/,
      );
      expect((await postSale(after, null)).created).toBe(true);
      await expect(postSale(before, null)).rejects.toThrow(
        /pays the referral share to the streamer's referrer/,
      );
      expect((await postSale(before, before.referrerId)).created).toBe(true);
      // The rule by itself, which the checkout asks for.
      const shares = (at: Date) =>
        asApp(db.sql, async (tx) => {
          const [row] = await tx<{ id: string | null }[]>`
            SELECT sale_referrer(${before.creatorId}, ${at}) AS id
          `;
          return row?.id;
        });
      expect(await shares(new Date(closedAt.getTime() - 1))).toBe(before.referrerId);
      expect(await shares(closedAt)).toBeNull();
    });

    it('moves a voided referral share handed back by a failed refund to the platform', async () => {
      for (const absorbed of [false, true]) {
        const f = await seedPaidOrder(db.sql, absorbed ? 'voidback_paid' : 'voidback');
        const sale = await postSale(f, f.referrerId);
        if (absorbed) {
          // Paid out before the refund, so the company absorbs it (T23).
          await payOut(db.sql, f.referrerId, [
            sale.entries.find((e) => e.line === 'referral')?.id ?? '',
          ]);
        }
        const reverse = (e: StoredLedgerLine): NewLedgerLine => {
          const referralAbsorbed = absorbed && e.line === 'referral';
          return {
            accountType: referralAbsorbed ? 'company_cost' : e.accountType,
            ...(referralAbsorbed || e.accountId === null ? {} : { accountId: e.accountId }),
            line:
              e.line === 'referral'
                ? absorbed
                  ? 'referrer_absorbed'
                  : 'referral_reversal'
                : 'reversal',
            amountCents: -e.amountCents,
            availableAt,
            reversesEntryId: e.id,
          };
        };
        const refund = await db.sql.begin((tx) =>
          insertEntryGroup(tx, {
            key: `refund:re_${absorbed ? 'paid' : 'held'}`,
            kind: 'refund',
            orderId: f.orderId,
            lines: sale.entries.map(reverse),
          }),
        );
        const [founder] = await db.sql<{ id: string }[]>`
          INSERT INTO users (email, email_normalized)
          VALUES (${`vb${absorbed ? 1 : 0}@group.test`}, ${`vb${absorbed ? 1 : 0}@group.test`})
          RETURNING id
        `;
        await db.sql`
          INSERT INTO referral_voids (referred_creator_id, reason, confirmed_by)
          VALUES (${f.creatorId}, 'same bank account', ${founder?.id ?? ''})
        `;
        const failed = {
          key: `refund_failed:re_${absorbed ? 'paid' : 'held'}`,
          kind: 'refund_failed' as const,
          orderId: f.orderId,
          lines: refund.entries.map((e): NewLedgerLine => ({
            accountType: e.accountType,
            ...(e.accountId === null ? {} : { accountId: e.accountId }),
            line: e.line,
            amountCents: -e.amountCents,
            availableAt,
            reversesEntryId: e.id,
          })),
        };
        if (absorbed) {
          // The company had absorbed a paid share: it stays paid, nothing moves (T23).
          expect((await db.sql.begin((tx) => insertEntryGroup(tx, failed))).created).toBe(true);
          continue;
        }
        await expect(db.sql.begin((tx) => insertEntryGroup(tx, failed))).rejects.toThrow(
          /the referral is voided: move the returned referral share to the platform/,
        );
        const referral = sale.entries.find((e) => e.line === 'referral') as StoredLedgerLine;
        await db.sql.begin(async (tx) => {
          await insertEntryGroup(tx, failed);
          await insertEntryGroup(tx, {
            key: `void:${referral.id}`,
            kind: 'void',
            orderId: f.orderId,
            lines: [
              {
                accountType: 'creator',
                accountId: f.referrerId,
                line: 'void_transfer',
                amountCents: -127n,
                availableAt,
                reversesEntryId: referral.id,
              },
              { accountType: 'platform', line: 'void_transfer', amountCents: 127n, availableAt },
            ],
          });
        });
      }
    });

    it('pays the platform instead once the referral is voided', async () => {
      const f = await seedPaidOrder(db.sql, 'refvoid');
      const [founder] = await db.sql<{ id: string }[]>`
        INSERT INTO users (email, email_normalized) VALUES ('f2@group.test', 'f2@group.test')
        RETURNING id
      `;
      await db.sql`
        INSERT INTO referral_voids (referred_creator_id, reason, confirmed_by)
        VALUES (${f.creatorId}, 'same card', ${founder?.id ?? ''})
      `;
      await expect(postSale(f, f.referrerId)).rejects.toThrow(/only while the referral counts/);
      expect((await postSale(f, null)).created).toBe(true);
    });

    describe('review of M0.13', () => {
      it('lets only the correction function add a referral after sign-up', async () => {
        const { creatorId: referrer } = await seedCreator(db.sql, 'rv_ref');
        const { creatorId: existing } = await seedCreator(db.sql, 'rv_old');
        await expect(
          asApp(
            db.sql,
            (tx) => tx`
            INSERT INTO referrals (referred_creator_id, referrer_creator_id, captured_via)
            VALUES (${existing}, ${referrer}, 'correction')
          `,
          ),
        ).rejects.toThrow(/only correct_referral\(\) adds a referral after sign-up/);
        // A correction row always says when and why.
        await expect(
          db.sql`
          INSERT INTO referrals (referred_creator_id, referrer_creator_id, captured_via)
          VALUES (${existing}, ${referrer}, 'correction')
        `,
        ).rejects.toThrow(/referrals_correction_explained/);
      });

      it('sets the lock time itself and refuses correction fields on an invite-link referral', async () => {
        const { creatorId: referrer } = await seedCreator(db.sql, 'rv_lock');
        const locked = await asApp(db.sql, async (tx) => {
          const { creatorId } = await seedCreator(tx, 'rv_lockrec');
          const [row] = await tx<{ future: boolean }[]>`
          INSERT INTO referrals (referred_creator_id, referrer_creator_id, captured_via, locked_at)
          VALUES (${creatorId}, ${referrer}, 'invite_link', '2999-01-01')
          RETURNING locked_at > now() + interval '1 day' AS future
        `;
          return row?.future;
        });
        expect(locked).toBe(false);
        await expect(
          asApp(db.sql, async (tx) => {
            const { creatorId } = await seedCreator(tx, 'rv_fake');
            await tx`
            INSERT INTO referrals (referred_creator_id, referrer_creator_id, captured_via,
              corrected_at, correction_reason)
            VALUES (${creatorId}, ${referrer}, 'invite_link', now(), 'made up')
          `;
          }),
        ).rejects.toThrow(/an invite-link referral is not a correction/);
      });

      it("keeps a creator's sign-up time out of the application's hands", async () => {
        const { creatorId } = await seedCreator(db.sql, 'rv_time');
        await expect(
          asApp(db.sql, (tx) => tx`UPDATE creators SET created_at = now() WHERE id = ${creatorId}`),
        ).rejects.toThrow(/permission denied/);
        // Other fields stay editable.
        await asApp(db.sql, (tx) => tx`UPDATE creators SET tier = 'full' WHERE id = ${creatorId}`);
        const backdated = await asApp(db.sql, async (tx) => {
          const [user] = await tx<{ id: string }[]>`
          INSERT INTO users (email, email_normalized) VALUES ('rvb@x.test', 'rvb@x.test') RETURNING id
        `;
          const [row] = await tx<{ backdated: boolean }[]>`
          INSERT INTO creators (user_id, handle, created_at)
          VALUES (${user?.id ?? ''}, 'rv_backdated', '2000-01-01')
          RETURNING created_at < now() - interval '1 day' AS backdated
        `;
          return row?.backdated;
        });
        expect(backdated).toBe(false);
      });

      it('checks referral lines even when the checks are run early, before the lines exist', async () => {
        const f = await seedPaidOrder(db.sql, 'rv_early');
        const { creatorId: stranger } = await seedCreator(db.sql, 'rv_stranger');
        await expect(
          db.sql.begin(async (tx) => {
            await tx`SET LOCAL ROLE sp_app`;
            const [group] = await tx<{ id: string }[]>`
            INSERT INTO ledger_entry_groups (idempotency_key, kind, order_id)
            VALUES (${`alloc:${f.orderId}`}, 'sale', ${f.orderId}) RETURNING id
          `;
            await tx`SET CONSTRAINTS ledger_entry_groups_referrals IMMEDIATE`;
            const [commission] = await tx<{ id: string }[]>`
            INSERT INTO ledger_entries (entry_group_id, position, order_id, account_type, account_id,
              line, amount_cents, available_at)
            VALUES (${group?.id ?? ''}, 0, ${f.orderId}, 'creator', ${f.creatorId}, 'commission', 762, now())
            RETURNING id
          `;
            await tx`
            INSERT INTO ledger_entries (entry_group_id, position, order_id, account_type, account_id,
              line, amount_cents, source_entry_id, available_at)
            VALUES (${group?.id ?? ''}, 1, ${f.orderId}, 'creator', ${stranger}, 'referral', 127,
              ${commission?.id ?? ''}, now())
          `;
            await tx`
            INSERT INTO ledger_entries (entry_group_id, position, order_id, account_type, account_id,
              line, amount_cents, available_at)
            VALUES (${group?.id ?? ''}, 2, ${f.orderId}, 'platform', NULL, 'platform_share', 0, now()),
                   (${group?.id ?? ''}, 3, ${f.orderId}, 'publisher', ${f.publisherId}, 'publisher_share', 1651, now())
          `;
          }),
        ).rejects.toThrow(/pays the referral share to the streamer's referrer/);
      });

      it('lets a won dispute stand after a void when the share it puts back was paid and absorbed', async () => {
        const f = await seedPaidOrder(db.sql, 'rv_paid');
        const sale = await postSale(f, f.referrerId);
        const negate = (entries: readonly StoredLedgerLine[]): NewLedgerLine[] =>
          entries.map((e) => ({
            accountType: e.accountType,
            ...(e.accountId === null ? {} : { accountId: e.accountId }),
            line: e.line,
            amountCents: -e.amountCents,
            availableAt,
            reversesEntryId: e.id,
          }));
        const reverse = (absorbed: boolean) =>
          sale.entries.map((e): NewLedgerLine => ({
            accountType: absorbed && e.line === 'referral' ? 'company_cost' : e.accountType,
            ...((absorbed && e.line === 'referral') || e.accountId === null
              ? {}
              : { accountId: e.accountId }),
            line:
              e.line === 'referral'
                ? absorbed
                  ? 'referrer_absorbed'
                  : 'referral_reversal'
                : 'reversal',
            amountCents: -e.amountCents,
            availableAt,
            reversesEntryId: e.id,
          }));
        const post = (input: Parameters<typeof insertEntryGroup>[1]) =>
          db.sql.begin((tx) => insertEntryGroup(tx, input));
        // A held reversal, undone before any void; the share is then paid out.
        const refund = await post({
          key: 'refund:re_rvp',
          kind: 'refund',
          orderId: f.orderId,
          lines: reverse(false),
        });
        await post({
          key: 'refund_failed:re_rvp',
          kind: 'refund_failed',
          orderId: f.orderId,
          lines: negate(refund.entries),
        });
        await payOut(db.sql, f.referrerId, [
          sale.entries.find((e) => e.line === 'referral')?.id ?? '',
        ]);
        const [founder] = await db.sql<{ id: string }[]>`
        INSERT INTO users (email, email_normalized) VALUES ('rvp@group.test', 'rvp@group.test') RETURNING id
      `;
        await db.sql`
        INSERT INTO referral_voids (referred_creator_id, reason, confirmed_by)
        VALUES (${f.creatorId}, 'self-referral', ${founder?.id ?? ''})
      `;
        // A dispute absorbs the paid share; winning it puts it back on the company account (T23).
        const withdrawn = await post({
          key: 'dispute:dp_rvp:withdrawn',
          kind: 'dispute_withdrawn',
          orderId: f.orderId,
          lines: reverse(true),
        });
        const won = await post({
          key: 'dispute:dp_rvp:reinstated',
          kind: 'dispute_reinstated',
          orderId: f.orderId,
          lines: negate(withdrawn.entries),
        });
        expect(won.created).toBe(true);
      });
    });

    describe('review of M0', () => {
      const negate = (entries: readonly StoredLedgerLine[]): NewLedgerLine[] =>
        entries.map((e) => ({
          accountType: e.accountType,
          ...(e.accountId === null ? {} : { accountId: e.accountId }),
          line: e.line,
          amountCents: -e.amountCents,
          availableAt,
          reversesEntryId: e.id,
        }));
      /** A refund or withdrawn dispute that reverses the referral share on the referrer's account. */
      const heldReversal = (sale: readonly StoredLedgerLine[]): NewLedgerLine[] =>
        sale.map((e) => ({
          accountType: e.accountType,
          ...(e.accountId === null ? {} : { accountId: e.accountId }),
          line: e.line === 'referral' ? 'referral_reversal' : 'reversal',
          amountCents: -e.amountCents,
          availableAt,
          reversesEntryId: e.id,
        }));
      const asAppPost = (input: Parameters<typeof insertEntryGroup>[1]) =>
        db.sql.begin(async (tx) => {
          await tx`SET LOCAL ROLE sp_app`;
          return insertEntryGroup(tx, input);
        });
      const remaining = async (lineId: string) => {
        const [row] = await db.sql<{ cents: string }[]>`
          SELECT ledger_line_remaining(${lineId})::text AS cents
        `;
        return row?.cents;
      };

      it('refuses a void group until a founder has recorded the void (P33)', async () => {
        const f = await seedPaidOrder(db.sql, 'm0_void');
        const sale = await postSale(f, f.referrerId);
        const referral = sale.entries.find((e) => e.line === 'referral') as StoredLedgerLine;
        const voidGroup = {
          key: `void:${referral.id}`,
          kind: 'void' as const,
          orderId: f.orderId,
          lines: [
            {
              accountType: 'creator' as const,
              accountId: f.referrerId,
              line: 'void_transfer' as const,
              amountCents: -127n,
              availableAt,
              reversesEntryId: referral.id,
            },
            {
              accountType: 'platform' as const,
              line: 'void_transfer' as const,
              amountCents: 127n,
              availableAt,
            },
          ],
        };
        await expect(asAppPost(voidGroup)).rejects.toThrow(
          /a void follows a founder's record of it \(record_referral_void\)/,
        );
        expect(await remaining(referral.id)).toBe('127');
        await recordReferralVoid(db.sql, f.creatorId);
        expect((await asAppPost(voidGroup)).created).toBe(true);
        expect(await remaining(referral.id)).toBe('0');
      });

      it('lets a won dispute or failed refund stand on a voided referral whose share was paid after a held reversal', async () => {
        for (const kind of ['dispute', 'refund'] as const) {
          const f = await seedPaidOrder(db.sql, `m0_draft_${kind}`);
          const sale = await postSale(f, f.referrerId);
          const referral = sale.entries.find((e) => e.line === 'referral') as StoredLedgerLine;
          let reversal: Awaited<ReturnType<typeof asAppPost>> | undefined;
          // The share sits in the month's draft payout ('included') when the dispute or refund
          // reverses it on the referrer's account; the draft is then approved, exported and paid.
          await payOut(db.sql, f.referrerId, [referral.id], {
            whileIncluded: async () => {
              reversal = await asAppPost({
                key: kind === 'dispute' ? 'dispute:dp_m0:withdrawn' : 'refund:re_m0',
                kind: kind === 'dispute' ? 'dispute_withdrawn' : 'refund',
                orderId: f.orderId,
                lines: heldReversal(sale.entries),
              });
            },
          });
          await recordReferralVoid(db.sql, f.creatorId);
          const undo = {
            key: kind === 'dispute' ? 'dispute:dp_m0:reinstated' : 'refund_failed:re_m0',
            kind: kind === 'dispute' ? ('dispute_reinstated' as const) : ('refund_failed' as const),
            orderId: f.orderId,
            lines: negate(reversal?.entries ?? []),
          };
          // With a void group in the same transaction, the void cannot move the paid share (T23)...
          await expect(
            db.sql.begin(async (tx) => {
              await tx`SET LOCAL ROLE sp_app`;
              await insertEntryGroup(tx, undo);
              await insertEntryGroup(tx, {
                key: `void:${referral.id}`,
                kind: 'void',
                orderId: f.orderId,
                lines: [
                  {
                    accountType: 'creator',
                    accountId: f.referrerId,
                    line: 'void_transfer',
                    amountCents: -127n,
                    availableAt,
                    reversesEntryId: referral.id,
                  },
                  {
                    accountType: 'platform',
                    line: 'void_transfer',
                    amountCents: 127n,
                    availableAt,
                  },
                ],
              });
            }),
          ).rejects.toThrow(/the company absorbs its reversal/);
          // ...so the win or the failed refund posts on its own, and the paid share stays paid.
          const undone = await asAppPost(undo);
          expect(undone.created).toBe(true);
          expect(await remaining(referral.id)).toBe('127');
        }
      });

      it('still asks for the void group while the share is unpaid', async () => {
        const f = await seedPaidOrder(db.sql, 'm0_unpaid');
        const sale = await postSale(f, f.referrerId);
        const withdrawn = await asAppPost({
          key: 'dispute:dp_m0u:withdrawn',
          kind: 'dispute_withdrawn',
          orderId: f.orderId,
          lines: heldReversal(sale.entries),
        });
        await recordReferralVoid(db.sql, f.creatorId);
        await expect(
          asAppPost({
            key: 'dispute:dp_m0u:reinstated',
            kind: 'dispute_reinstated',
            orderId: f.orderId,
            lines: negate(withdrawn.entries),
          }),
        ).rejects.toThrow(
          /the referral is voided: move the returned referral share to the platform/,
        );
      });
    });
  });
});
