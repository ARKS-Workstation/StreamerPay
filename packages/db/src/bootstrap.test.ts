import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startThrowawayCluster, type ThrowawayCluster } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { migrate, MIGRATIONS_DIR } from './migrate';

/**
 * The first migration of a new managed database (M0 review): its own cluster, so the roles do not
 * exist yet, migrated by a non-superuser admin that may create roles and databases, as
 * DigitalOcean's `doadmin` is. Then the routine migrate login, a member of sp_migrator.
 */
describe('bootstrapping a new database as a non-superuser admin (docs/db.md)', () => {
  let cluster: ThrowawayCluster;
  let root: postgres.Sql;
  const urlFor = (user: string, database: string) => {
    const url = new URL(cluster.adminUrl);
    url.username = user;
    url.pathname = `/${database}`;
    return url.toString();
  };

  beforeAll(async () => {
    cluster = await startThrowawayCluster();
    root = postgres(cluster.adminUrl, { max: 1, onnotice: () => undefined });
    await root`CREATE ROLE bootstrap_admin LOGIN CREATEROLE CREATEDB`;
    await root`CREATE DATABASE app OWNER bootstrap_admin`;
    await root`CREATE DATABASE second OWNER bootstrap_admin`;
  }, 60_000);

  afterAll(async () => {
    await root?.end({ timeout: 5 });
    await cluster?.stop();
  });

  it('migrates from empty, and lets the admin act as the owner roles', async () => {
    const result = await migrate(urlFor('bootstrap_admin', 'app'));
    expect(result.applied.length).toBeGreaterThan(20);
    const [roles] = await root<{ superuser: boolean; set: boolean; usage: boolean }[]>`
      SELECT (SELECT rolsuper FROM pg_roles WHERE rolname = 'bootstrap_admin') AS superuser,
             pg_has_role('bootstrap_admin', 'sp_migrator', 'SET') AND pg_has_role('bootstrap_admin', 'sp_definer', 'SET') AS set,
             pg_has_role('bootstrap_admin', 'sp_migrator', 'USAGE') AS usage
    `;
    expect(roles).toEqual({ superuser: false, set: true, usage: true });
  }, 120_000);

  it('applies routine migrations as the migrate login, and refuses role migrations clearly', async () => {
    const admin = postgres(urlFor('bootstrap_admin', 'app'), { max: 1, onnotice: () => undefined });
    try {
      await admin`CREATE ROLE routine_migrate LOGIN IN ROLE sp_migrator`;
    } finally {
      await admin.end({ timeout: 5 });
    }
    // Nothing pending: the routine login runs the migrator without complaint.
    expect((await migrate(urlFor('routine_migrate', 'app'))).applied).toEqual([]);

    // A database whose last role migration is still pending: the admin applies all but it, then
    // the routine login is told to use the admin login instead of failing halfway.
    const dir = await mkdtemp(join(tmpdir(), 'sp-migrations-'));
    try {
      await cp(MIGRATIONS_DIR, dir, { recursive: true });
      const journalPath = join(dir, 'meta', '_journal.json');
      const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
        entries: { tag: string }[];
      };
      journal.entries = journal.entries.filter((entry) => entry.tag !== '0022_no_temp_tables');
      await writeFile(journalPath, JSON.stringify(journal));
      await migrate(urlFor('bootstrap_admin', 'second'), dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    await expect(migrate(urlFor('routine_migrate', 'second'))).rejects.toThrow(
      /0022_no_temp_tables changes roles or database privileges: apply it with the admin login/,
    );
    expect((await migrate(urlFor('bootstrap_admin', 'second'))).applied).toEqual([
      '0022_no_temp_tables',
    ]);
  }, 120_000);
});
