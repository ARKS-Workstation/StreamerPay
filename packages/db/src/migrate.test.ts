import { mkdtemp, cp, appendFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { describe, expect, it } from 'vitest';

import { MIGRATIONS_DIR, migrate } from './migrate.js';

describe('migrations', () => {
  const db = useTestDatabase();

  it(
    'apply from an empty database, then report nothing pending',
    async () => {
      const first = await migrate(db.url);
      expect(first.applied[0]).toBe('0000_roles');
      expect(first.alreadyApplied).toEqual([]);

      const second = await migrate(db.url);
      expect(second.applied).toEqual([]);
      expect(second.alreadyApplied).toEqual(first.applied);

      const rows = await db.sql<{ tag: string }[]>`SELECT tag FROM schema_migrations ORDER BY tag`;
      expect(rows.map((r) => r.tag)).toEqual(first.applied);
    },
    DATABASE_HOOK_TIMEOUT_MS,
  );

  it('create the three roles, none of which can log in', async () => {
    const roles = await db.sql<{ rolname: string; rolcanlogin: boolean }[]>`
      SELECT rolname, rolcanlogin FROM pg_roles
      WHERE rolname IN ('sp_migrator', 'sp_app', 'sp_definer') ORDER BY rolname
    `;
    expect(roles).toEqual([
      { rolname: 'sp_app', rolcanlogin: false },
      { rolname: 'sp_definer', rolcanlogin: false },
      { rolname: 'sp_migrator', rolcanlogin: false },
    ]);
  });

  it('make sp_migrator the owner of what migrations create', async () => {
    const [owner] = await db.sql<{ owner: string }[]>`
      SELECT tableowner AS owner FROM pg_tables WHERE tablename = 'schema_migrations'
    `;
    expect(owner?.owner).toBe('sp_migrator');
  });

  it('stop sp_app from creating tables', async () => {
    await expect(
      db.sql.begin(async (tx) => {
        await tx`SET LOCAL ROLE sp_app`;
        await tx`CREATE TABLE sneaky (id int)`;
      }),
    ).rejects.toThrow(/permission denied for schema public/);
  });

  it('stop sp_app from reading or changing the migration bookkeeping', async () => {
    await expect(
      db.sql.begin(async (tx) => {
        await tx`SET LOCAL ROLE sp_app`;
        await tx`SELECT * FROM schema_migrations`;
      }),
    ).rejects.toThrow(/permission denied/);
  });

  it(
    'refuse to run when an applied migration file was edited',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'sp-migrations-'));
      try {
        await cp(MIGRATIONS_DIR, dir, { recursive: true });
        await appendFile(join(dir, '0000_roles.sql'), '\n-- edited after it was applied\n');
        await expect(migrate(db.url, dir)).rejects.toThrow(/changed after it was applied/);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    DATABASE_HOOK_TIMEOUT_MS,
  );
});
