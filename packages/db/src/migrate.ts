import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import postgres from 'postgres';

import { postgresSsl } from './tls';

/** Folder with the drizzle-kit journal and the plain SQL migrations. */
export const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

/**
 * Migrations that change roles, memberships, schema privileges or extensions, or create a schema, start as
 * the connecting user; all
 * others start as sp_migrator. This picks the starting role only: any file could RESET ROLE, so
 * review of every migration is the guard, and in production the migrate login is a member of
 * sp_migrator, not a superuser (docs/db.md).
 */
const ROLE_MIGRATIONS: ReadonlySet<string> = new Set([
  '0000_roles',
  '0006_definer_roles',
  '0008_definer_lockdown',
  '0009_extensions',
  '0013_pgboss',
  '0022_no_temp_tables',
  '0100_definer_functions_later',
]);

/** Statement separator drizzle-kit writes into migration files. */
const BREAKPOINT = '--> statement-breakpoint';

interface JournalEntry {
  idx: number;
  tag: string;
}

export interface Migration {
  tag: string;
  sql: string;
  checksum: string;
}

export interface MigrateResult {
  applied: string[];
  alreadyApplied: string[];
}

/** Reads the migrations in journal order. */
export async function loadMigrations(dir: string = MIGRATIONS_DIR): Promise<Migration[]> {
  const journal = JSON.parse(await readFile(join(dir, 'meta', '_journal.json'), 'utf8')) as {
    entries: JournalEntry[];
  };
  const entries = [...journal.entries].sort((a, b) => a.idx - b.idx);
  return Promise.all(
    entries.map(async ({ tag }) => {
      const sql = await readFile(join(dir, `${tag}.sql`), 'utf8');
      return { tag, sql, checksum: createHash('sha256').update(sql).digest('hex') };
    }),
  );
}

/**
 * Applies every pending migration in order, each in its own transaction, recording it in
 * `schema_migrations`. Migrations after the roles migration run as sp_migrator, so it owns
 * everything they create. An applied migration whose file has since changed stops the run:
 * migrations are never edited once applied (expand then contract, docs/db.md). With the cluster's
 * CA certificate (`ca`), the server is verified against it.
 */
export async function migrate(
  databaseUrl: string,
  dir: string = MIGRATIONS_DIR,
  options: { ca?: string } = {},
): Promise<MigrateResult> {
  const migrations = await loadMigrations(dir);
  const sql = postgres(databaseUrl, {
    max: 1,
    ssl: postgresSsl(options.ca),
    onnotice: () => undefined,
  });
  const result: MigrateResult = { applied: [], alreadyApplied: [] };

  try {
    await sql.begin(async (tx) => {
      // One migration run per database at a time.
      await tx`SELECT pg_advisory_xact_lock(hashtext('streamerpay:migrate'))`;

      // The bookkeeping table is created by the first run, owned by sp_migrator once it exists.
      const [{ exists } = { exists: false }] = await tx<{ exists: boolean }[]>`
        SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists
      `;
      const applied = new Map<string, string>();
      if (exists) {
        const rows = await tx<{ tag: string; checksum: string }[]>`
          SELECT tag, checksum FROM schema_migrations
        `;
        for (const row of rows) applied.set(row.tag, row.checksum);
      }

      for (const migration of migrations) {
        const previous = applied.get(migration.tag);
        if (previous !== undefined) {
          if (previous !== migration.checksum) {
            throw new Error(
              `Migration ${migration.tag} was changed after it was applied; add a new migration instead`,
            );
          }
          result.alreadyApplied.push(migration.tag);
          continue;
        }

        const asOwner = !ROLE_MIGRATIONS.has(migration.tag);
        if (!asOwner) {
          // Roles, memberships and database privileges need the admin login (one that can create
          // roles). The routine migrate login cannot apply these; say so instead of failing halfway.
          const [admin] = await tx<{ ok: boolean }[]>`
            SELECT rolsuper OR rolcreaterole AS ok FROM pg_roles WHERE rolname = current_user
          `;
          if (!admin?.ok) {
            throw new Error(
              `Migration ${migration.tag} changes roles or database privileges: apply it with the admin login first (docs/db.md, "Applying migrations")`,
            );
          }
        }
        await tx.savepoint(async (step) => {
          if (asOwner) await step`SET LOCAL ROLE sp_migrator`;
          for (const statement of migration.sql.split(BREAKPOINT)) {
            if (statement.trim() !== '') await step.unsafe(statement);
          }
          if (!asOwner) {
            await step.unsafe(`SET LOCAL ROLE sp_migrator`);
            await step.unsafe(`
              CREATE TABLE IF NOT EXISTS schema_migrations (
                tag text PRIMARY KEY,
                checksum text NOT NULL,
                applied_at timestamptz NOT NULL DEFAULT now()
              )
            `);
            await step.unsafe(`REVOKE ALL ON schema_migrations FROM sp_app, sp_definer`);
          }
          await step`INSERT INTO schema_migrations (tag, checksum) VALUES (${migration.tag}, ${migration.checksum})`;
          await step`RESET ROLE`;
        });
        result.applied.push(migration.tag);
      }
    });
  } finally {
    await sql.end();
  }

  return result;
}
