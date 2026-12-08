import { terms } from '@sp/config';
import type postgres from 'postgres';
import { describe, expect, it } from 'vitest';

import { asApp, seedCreator, seedPaidOrder, useMigratedDatabase } from './test-helpers.js';

/** Runs `body` as the application role in a transaction that commits. */
function asAppCommitted<T>(
  sql: postgres.Sql,
  body: (tx: postgres.TransactionSql) => Promise<T>,
): Promise<T> {
  return sql.begin(async (tx) => {
    await tx`SET LOCAL ROLE sp_app`;
    return body(tx);
  }) as Promise<T>;
}

describe('definer functions (plan 4.2, T48, P13, P33)', () => {
  const db = useMigratedDatabase();

  /** A user on the founders list, as the owners add them (not the application). */
  async function founder(name: string): Promise<string> {
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized)
      VALUES (${`${name}@group.test`}, ${`${name}@group.test`}) RETURNING id
    `;
    await db.sql`INSERT INTO founders (user_id) VALUES (${row?.id ?? ''})`;
    return row?.id ?? '';
  }

  /** A referrer, a later recruit referred through the invite link, and another earlier creator. */
  async function referredRecruit(name: string) {
    const { creatorId: referrer } = await seedCreator(db.sql, `${name}_ref`);
    const { creatorId: other } = await seedCreator(db.sql, `${name}_oth`);
    const recruit = await db.sql.begin(async (tx) => {
      const { creatorId } = await seedCreator(tx, `${name}_rec`);
      await tx`
        INSERT INTO referrals (referred_creator_id, referrer_creator_id, captured_via)
        VALUES (${creatorId}, ${referrer}, 'invite_link')
      `;
      return creatorId;
    });
    return { referrer, other, recruit };
  }

  const auditFor = (entity: string) =>
    db.sql<{ actor: string; action: string; before: unknown; after: unknown; reason: string }[]>`
      SELECT actor, action, before, after, reason FROM audit_log WHERE entity = ${entity} ORDER BY at
    `;

  it('are owned by sp_definer, run as their owner, pin their search_path and are callable by the application only', async () => {
    const rows = await db.sql<
      {
        proname: string;
        owner: string;
        prosecdef: boolean;
        proconfig: string[] | null;
        app: boolean;
        public: boolean;
      }[]
    >`
      SELECT p.proname, pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proconfig,
        has_function_privilege('sp_app', p.oid, 'EXECUTE') AS app,
        coalesce(p.proacl::text LIKE '%=X/%', true) AND p.proacl IS NULL AS public
      FROM pg_proc p
      WHERE p.proname IN ('correct_referral', 'record_referral_void', 'reassign_code')
      ORDER BY p.proname
    `;
    expect(rows.map((r) => r.proname)).toEqual([
      'correct_referral',
      'reassign_code',
      'record_referral_void',
    ]);
    for (const row of rows) {
      expect(row.owner).toBe('sp_definer');
      expect(row.prosecdef).toBe(true);
      expect(row.proconfig).toEqual(['search_path=public, pg_temp']);
      expect(row.app).toBe(true);
    }
    const [publicExec] = await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_proc p, aclexplode(p.proacl) a
      WHERE p.proname IN ('correct_referral', 'record_referral_void', 'reassign_code') AND a.grantee = 0
    `;
    expect(publicExec?.n).toBe(0);
  });

  it('leave none of our functions in the public schema callable by PUBLIC', async () => {
    const rows = await db.sql<{ proname: string }[]>`
      SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        -- Our own functions; an extension's (btree_gist) are its own and stay as it ships them.
        AND pg_get_userbyid(p.proowner) IN ('sp_migrator', 'sp_definer')
        AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0))
      ORDER BY p.proname
    `;
    expect(rows.map((r) => r.proname)).toEqual([]);
  });

  it('keep the correction window equal to referral_correction_days in @sp/config', async () => {
    const [row] = await db.sql<{ days: number }[]>`SELECT referral_correction_days() AS days`;
    expect(row?.days).toBe(terms.referral_correction_days);
  });

  describe('review of M0.14', () => {
    it('counts a paid sale still awaiting attribution as the first sale, for corrections and reassignments', async () => {
      const f = await founder('rv_pending');
      const order = await seedPaidOrder(db.sql, 'rvpending', { attribution: null });
      const { creatorId: other } = await seedCreator(db.sql, 'rvpending_o');
      await db.sql`UPDATE creators SET created_at = now() - interval '2 days' WHERE id = ${other}`;
      await expect(
        asAppCommitted(
          db.sql,
          (tx) => tx`SELECT correct_referral(${order.creatorId}, ${other}, 'x', ${f})`,
        ),
      ).rejects.toThrow(/after the streamer's first credited sale/);
      await expect(
        asAppCommitted(
          db.sql,
          (tx) => tx`SELECT reassign_code(${order.codeId}, ${other}, 'x', ${f})`,
        ),
      ).rejects.toThrow(/only before it has any credited sale/);
      expect(await auditFor(`referral:${order.creatorId}`)).toHaveLength(0);
    });

    it('measures the correction window at the moment of the correction, not the transaction start', async () => {
      const f = await founder('rv_clock');
      const { other, recruit } = await referredRecruit('rvclock');
      await db.sql`
        UPDATE creators SET created_at = clock_timestamp()
          - make_interval(days => ${terms.referral_correction_days}) + interval '1 second'
        WHERE id = ${recruit}
      `;
      await db.sql`
        UPDATE creators SET created_at = now() - make_interval(days => ${terms.referral_correction_days + 5})
        WHERE id IN (${other}, (SELECT referrer_creator_id FROM referrals WHERE referred_creator_id = ${recruit}))
      `;
      await expect(
        asAppCommitted(db.sql, async (tx) => {
          await tx`SELECT pg_sleep(1.5)`;
          await tx`SELECT correct_referral(${recruit}, ${other}, 'late', ${f})`;
        }),
      ).rejects.toThrow(/can be corrected only within 30 days of sign-up/);
    });

    it('serializes a payment through a code with a correction and with a reassignment', async () => {
      const f = await founder('rv_race');
      /** A payment through the code, inserted and held open for 0.4 s before it commits. */
      const holdPayment = async (codeId: string, buyer: string) => {
        const [user] = await db.sql<{ id: string }[]>`
          INSERT INTO users (email, email_normalized) VALUES (${`${buyer}@b.test`}, ${`${buyer}@b.test`})
          RETURNING id
        `;
        return db.sql.begin(async (tx) => {
          await tx`
            INSERT INTO orders (buyer_user_id, game_id, creator_code_id, code_source, status,
              list_price_cents, discount_cents, price_cents, snapshot, tax_cents, total_cents,
              fee_cents, n_cents, paid_at)
            SELECT ${user?.id ?? ''}, id, ${codeId}, 'link', 'paid', 2999, 300, 2699, ${tx.json({})},
              0, 2699, 159, 2540, now()
            FROM games WHERE slug = 'horror'
          `;
          await tx`SELECT pg_sleep(0.4)`;
        });
      };
      const codeFor = async (creatorId: string, code: string) => {
        const [row] = await db.sql<{ id: string }[]>`
          INSERT INTO creator_codes (creator_id, code, is_primary) VALUES (${creatorId}, ${code}, true)
          RETURNING id
        `;
        return row?.id ?? '';
      };

      // The correction waits for the payment, then sees the sale and refuses.
      const { other, recruit } = await referredRecruit('rvrace');
      const recruitCode = await codeFor(recruit, 'RVRACE_REC');
      const payment = holdPayment(recruitCode, 'rvrace_buyer');
      await new Promise((resolve) => setTimeout(resolve, 100));
      const correction = asAppCommitted(
        db.sql,
        (tx) => tx`SELECT correct_referral(${recruit}, ${other}, 'x', ${f})`,
      );
      const first = await Promise.allSettled([payment, correction]);
      expect(first.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);

      // The reassignment waits for the payment, then sees the sale and refuses.
      const { creatorId: holder } = await seedCreator(db.sql, 'rvrace_h');
      const { creatorId: claimant } = await seedCreator(db.sql, 'rvrace_c');
      const heldCode = await codeFor(holder, 'RVRACE_HELD');
      const payment2 = holdPayment(heldCode, 'rvrace_buyer2');
      await new Promise((resolve) => setTimeout(resolve, 100));
      const reassign = asAppCommitted(
        db.sql,
        (tx) => tx`SELECT reassign_code(${heldCode}, ${claimant}, 'x', ${f})`,
      );
      const second = await Promise.allSettled([payment2, reassign]);
      expect(second.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    });

    it('lets only the definer functions write their audit actions', async () => {
      const f = await founder('rv_forge');
      for (const action of ['referral.correct', 'referral.void', 'code.reassign']) {
        await expect(
          asApp(
            db.sql,
            (tx) => tx`
              INSERT INTO audit_log (actor, action, entity, reason)
              VALUES (${`founder:${f}`}, ${action}, 'referral:x', 'forged')
            `,
          ),
        ).rejects.toThrow(/only the definer functions write/);
      }
    });

    it("keeps the founders list out of the application's hands and sp_definer out of the schema", async () => {
      const [user] = await db.sql<{ id: string }[]>`
        INSERT INTO users (email, email_normalized) VALUES ('rvf@x.test', 'rvf@x.test') RETURNING id
      `;
      await expect(
        asApp(db.sql, (tx) => tx`INSERT INTO founders (user_id) VALUES (${user?.id ?? ''})`),
      ).rejects.toThrow(/permission denied/);
      const [row] = await db.sql<{ create: boolean; ledger: boolean }[]>`
        SELECT has_schema_privilege('sp_definer', 'public', 'CREATE') AS create,
          has_function_privilege('sp_definer', 'ledger_check_group(uuid)', 'EXECUTE') AS ledger
      `;
      expect(row).toEqual({ create: false, ledger: false });
    });
  });

  describe('correct_referral (T48)', () => {
    it('AT-21 corrects a referral within the window and before any credited sale, with an audit entry', async () => {
      const f = await founder('fix_ok');
      const { other, recruit } = await referredRecruit('fixok');
      await asAppCommitted(
        db.sql,
        (tx) =>
          tx`SELECT correct_referral(${recruit}, ${other}, 'joined through the wrong link', ${f})`,
      );
      const [row] = await db.sql<
        { referrer_creator_id: string; correction_reason: string; captured_via: string }[]
      >`
        SELECT referrer_creator_id, correction_reason, captured_via FROM referrals WHERE referred_creator_id = ${recruit}
      `;
      expect(row).toMatchObject({
        referrer_creator_id: other,
        correction_reason: 'joined through the wrong link',
        captured_via: 'invite_link',
      });
      const audit = await auditFor(`referral:${recruit}`);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        actor: `founder:${f}`,
        action: 'referral.correct',
        reason: 'joined through the wrong link',
      });
    });

    it('AT-21 rejects a correction after the correction window', async () => {
      const f = await founder('fix_late');
      const { other, recruit } = await referredRecruit('fixlate');
      await db.sql`
        UPDATE creators SET created_at = now() - make_interval(days => ${terms.referral_correction_days + 1})
        WHERE id = ${recruit}
      `;
      // The referrer and the other creator must still have signed up earlier.
      await db.sql`
        UPDATE creators SET created_at = now() - make_interval(days => ${terms.referral_correction_days + 5})
        WHERE id IN (${other}, (SELECT referrer_creator_id FROM referrals WHERE referred_creator_id = ${recruit}))
      `;
      await expect(
        asAppCommitted(
          db.sql,
          (tx) => tx`SELECT correct_referral(${recruit}, ${other}, 'late', ${f})`,
        ),
      ).rejects.toThrow(/can be corrected only within 30 days of sign-up/);
      expect(await auditFor(`referral:${recruit}`)).toHaveLength(0);
    });

    it("AT-21 rejects a correction after the recruit's first credited sale", async () => {
      const f = await founder('fix_sold');
      const order = await seedPaidOrder(db.sql, 'fixsold');
      const { creatorId: other } = await seedCreator(db.sql, 'fixsold_o');
      // `other` signed up after the recruit, so give it an earlier sign-up for the test.
      await db.sql`UPDATE creators SET created_at = now() - interval '2 days' WHERE id = ${other}`;
      await expect(
        asAppCommitted(
          db.sql,
          (tx) => tx`SELECT correct_referral(${order.creatorId}, ${other}, 'after a sale', ${f})`,
        ),
      ).rejects.toThrow(/after the streamer's first credited sale/);
    });

    it('adds a missing referral as a correction, refuses a voided one, and needs a reason and a founder', async () => {
      const f = await founder('fix_add');
      const { creatorId: referrer } = await seedCreator(db.sql, 'fixadd_ref');
      const { creatorId: recruit } = await seedCreator(db.sql, 'fixadd_rec');
      await expect(
        asAppCommitted(
          db.sql,
          (tx) => tx`SELECT correct_referral(${recruit}, ${referrer}, '  ', ${f})`,
        ),
      ).rejects.toThrow(/a reason is required/);
      await expect(
        asAppCommitted(
          db.sql,
          (tx) => tx`SELECT correct_referral(${recruit}, ${referrer}, 'missed link', ${referrer})`,
        ),
      ).rejects.toThrow(/is not a founder/);
      await asAppCommitted(
        db.sql,
        (tx) => tx`SELECT correct_referral(${recruit}, ${referrer}, 'missed link', ${f})`,
      );
      const [row] = await db.sql<{ captured_via: string }[]>`
        SELECT captured_via FROM referrals WHERE referred_creator_id = ${recruit}
      `;
      expect(row?.captured_via).toBe('correction');
      await asAppCommitted(
        db.sql,
        (tx) => tx`SELECT record_referral_void(${recruit}, 'same bank account', ${f})`,
      );
      const { creatorId: another } = await seedCreator(db.sql, 'fixadd_an');
      await db.sql`UPDATE creators SET created_at = now() - interval '2 days' WHERE id = ${another}`;
      await expect(
        asAppCommitted(
          db.sql,
          (tx) => tx`SELECT correct_referral(${recruit}, ${another}, 'x', ${f})`,
        ),
      ).rejects.toThrow(/a voided referral is final/);
    });

    it('refuses to run under REPEATABLE READ', async () => {
      const f = await founder('fix_rr');
      const { other, recruit } = await referredRecruit('fixrr');
      await expect(
        db.sql.begin('isolation level repeatable read', async (tx) => {
          await tx`SET LOCAL ROLE sp_app`;
          await tx`SELECT correct_referral(${recruit}, ${other}, 'x', ${f})`;
        }),
      ).rejects.toThrow(/under READ COMMITTED/);
    });
  });

  describe('record_referral_void (P33)', () => {
    it('records the confirming founder once, with an audit entry', async () => {
      const f = await founder('void_ok');
      const { recruit } = await referredRecruit('voidok');
      await expect(
        asApp(
          db.sql,
          (tx) =>
            tx`INSERT INTO referral_voids (referred_creator_id, reason, confirmed_by) VALUES (${recruit}, 'x', ${f})`,
        ),
      ).rejects.toThrow(/permission denied/);
      await asAppCommitted(
        db.sql,
        (tx) => tx`SELECT record_referral_void(${recruit}, 'same card fingerprint', ${f})`,
      );
      const [row] = await db.sql<{ confirmed_by: string; reason: string }[]>`
        SELECT confirmed_by, reason FROM referral_voids WHERE referred_creator_id = ${recruit}
      `;
      expect(row).toMatchObject({ confirmed_by: f, reason: 'same card fingerprint' });
      expect((await auditFor(`referral:${recruit}`))[0]).toMatchObject({
        action: 'referral.void',
        actor: `founder:${f}`,
      });
      await expect(
        asAppCommitted(db.sql, (tx) => tx`SELECT record_referral_void(${recruit}, 'again', ${f})`),
      ).rejects.toThrow(/already voided/);
      const { creatorId: unreferred } = await seedCreator(db.sql, 'void_none');
      await expect(
        asAppCommitted(db.sql, (tx) => tx`SELECT record_referral_void(${unreferred}, 'x', ${f})`),
      ).rejects.toThrow(/has no referral to void/);
    });
  });

  describe('reassign_code (P13)', () => {
    it('hands a code to another creator before any credited sale, with an audit entry', async () => {
      const f = await founder('code_ok');
      const { creatorId: impostor } = await seedCreator(db.sql, 'code_imp');
      const { creatorId: real } = await seedCreator(db.sql, 'code_real');
      const [code] = await db.sql<{ id: string }[]>`
        INSERT INTO creator_codes (creator_id, code, is_primary) VALUES (${impostor}, 'FAMOUSCHANNEL', true) RETURNING id
      `;
      await expect(
        asApp(
          db.sql,
          (tx) => tx`UPDATE creator_codes SET creator_id = ${real} WHERE id = ${code?.id ?? ''}`,
        ),
      ).rejects.toThrow(/permission denied/);
      await asAppCommitted(
        db.sql,
        (tx) =>
          tx`SELECT reassign_code(${code?.id ?? ''}, ${real}, 'the real channel verified ownership', ${f})`,
      );
      const [row] = await db.sql<{ creator_id: string; is_primary: boolean }[]>`
        SELECT creator_id, is_primary FROM creator_codes WHERE id = ${code?.id ?? ''}
      `;
      expect(row).toEqual({ creator_id: real, is_primary: true });
      expect((await auditFor(`creator_code:${code?.id ?? ''}`))[0]).toMatchObject({
        action: 'code.reassign',
        before: { creator_id: impostor, code: 'FAMOUSCHANNEL', is_primary: true },
        after: { creator_id: real, code: 'FAMOUSCHANNEL', is_primary: true },
      });
    });

    it('refuses once the code has a credited sale', async () => {
      const f = await founder('code_sold');
      const order = await seedPaidOrder(db.sql, 'codesold');
      const { creatorId: other } = await seedCreator(db.sql, 'codesold_o');
      await expect(
        asAppCommitted(
          db.sql,
          (tx) => tx`SELECT reassign_code(${order.codeId}, ${other}, 'too late', ${f})`,
        ),
      ).rejects.toThrow(/only before it has any credited sale/);
    });

    it('keeps the new owner at one primary code', async () => {
      const f = await founder('code_prim');
      const { creatorId: a } = await seedCreator(db.sql, 'codeprim_a');
      const { creatorId: b } = await seedCreator(db.sql, 'codeprim_b');
      const [code] = await db.sql<{ id: string }[]>`
        INSERT INTO creator_codes (creator_id, code, is_primary) VALUES (${a}, 'CODEPRIM_A', true) RETURNING id
      `;
      await db.sql`INSERT INTO creator_codes (creator_id, code, is_primary) VALUES (${b}, 'CODEPRIM_B', true)`;
      await asAppCommitted(
        db.sql,
        (tx) => tx`SELECT reassign_code(${code?.id ?? ''}, ${b}, 'impersonation', ${f})`,
      );
      const [row] = await db.sql<
        { is_primary: boolean }[]
      >`SELECT is_primary FROM creator_codes WHERE id = ${code?.id ?? ''}`;
      expect(row?.is_primary).toBe(false);
    });
  });
});
