import { describe, expect, it } from 'vitest';

import { issueConsoleInvite } from './console';
import { useMigratedDatabase } from './test-helpers';

describe('functions cannot be shown shadow tables (M0.25 review)', () => {
  const db = useMigratedDatabase();

  it('pins search_path on every function our roles own', async () => {
    const unpinned = await db.sql<{ fn: string }[]>`
      SELECT p.oid::regprocedure::text AS fn
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND pg_get_userbyid(p.proowner) IN ('sp_migrator', 'sp_definer')
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
        AND NOT coalesce('search_path=public, pg_temp' = ANY (p.proconfig), false)
      ORDER BY 1
    `;
    expect(unpinned).toEqual([]);
  });

  it('gives the application role no temporary tables', async () => {
    await expect(
      db.sql.begin(async (tx) => {
        await tx`SET LOCAL ROLE sp_app`;
        await tx`CREATE TEMP TABLE founders (user_id uuid)`;
      }),
    ).rejects.toThrow(/permission denied to create temporary tables/);
  });

  it('checks a switch change against the real founders and audit log, not temporary ones', async () => {
    const { userId: owner } = await issueConsoleInvite(db.sql, {
      email: 'shadow.owner@example.test',
      now: new Date(),
    });
    const [fan] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('shadow.fan@example.test', 'shadow.fan@example.test')
      RETURNING id
    `;
    const at = new Date(Date.now() + 60_000);
    // Even a session that could make temporary tables (here the superuser, before it becomes the
    // application role) cannot fool the triggers with them.
    for (const changedBy of [fan?.id ?? '', owner]) {
      await expect(
        db.sql.begin(async (tx) => {
          await tx`CREATE TEMP TABLE founders (user_id uuid) ON COMMIT DROP`;
          await tx`INSERT INTO pg_temp.founders VALUES (${changedBy})`;
          await tx`CREATE TEMP TABLE users (id uuid, deleted_at timestamptz) ON COMMIT DROP`;
          await tx`INSERT INTO pg_temp.users VALUES (${changedBy}, NULL)`;
          await tx`CREATE TEMP TABLE audit_log (actor text, action text, entity text, at timestamptz, reason text) ON COMMIT DROP`;
          await tx`INSERT INTO pg_temp.audit_log VALUES (${`founder:${changedBy}`}, 'runtime_switch.change', 'runtime_switch:payout_drafting', ${at}, 'x')`;
          await tx`SET LOCAL ROLE sp_app`;
          await tx`UPDATE runtime_switches SET is_on = false, changed_by = ${changedBy}, changed_at = ${at}
                   WHERE name = 'payout_drafting'`;
        }),
      ).rejects.toThrow(changedBy === owner ? /without an audit row/ : /only an owner/);
    }
    const [row] = await db.sql<{ is_on: boolean }[]>`
      SELECT is_on FROM runtime_switches WHERE name = 'payout_drafting'
    `;
    expect(row?.is_on).toBe(true);
  });
});
