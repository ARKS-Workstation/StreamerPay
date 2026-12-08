import type postgres from 'postgres';
import { describe, expect, it } from 'vitest';

import { insertEntryGroup, type NewLedgerLine, type StoredLedgerLine } from './ledger.js';
import {
  asApp,
  type PaidOrderFixture,
  seedCreator,
  seedPaidOrder,
  useMigratedDatabase,
} from './test-helpers.js';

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
          VALUES ('founder:0190a1b2-0000-7000-8000-000000000000', 'referral.correct',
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

    it('moves a voided referral share handed back by a failed refund to the platform', async () => {
      for (const absorbed of [false, true]) {
        const f = await seedPaidOrder(db.sql, absorbed ? 'voidback_paid' : 'voidback');
        const sale = await postSale(f, f.referrerId);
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
      await expect(postSale(f, f.referrerId)).rejects.toThrow(
        /only while the referral is not voided/,
      );
      expect((await postSale(f, null)).created).toBe(true);
    });
  });
});
