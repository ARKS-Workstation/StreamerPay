import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BACKUP_DAYS } from '@sp/config';
import { postgresSsl } from '@sp/db';
import type { ObjectStorage } from '@sp/integrations';
import postgres from 'postgres';

import { defineJob } from './jobs';

/**
 * The weekly logical dump and the restore drill (plan 3.9, M0 exit). The dump runs inside one
 * repeatable-read transaction: it exports that transaction's snapshot, counts every table in it,
 * and has pg_dump read the same snapshot, so the manifest's counts are exactly what the dump holds,
 * however busy the database is. The drill restores the latest dump into a scratch database and
 * compares every count with the manifest.
 */

export const DUMP_PREFIX = 'dumps/';

export interface DumpManifest {
  version: 1;
  createdAt: string;
  dumpKey: string;
  bytes: number;
  tables: { schema: string; table: string; rows: number }[];
}

/** The schemas whose tables are counted: ours and the job queue's. */
const COUNTED_SCHEMAS = ['public', 'pgboss'];

/**
 * Tables of which a dump has no rows. What YouTube tells us is refreshed or deleted within 30 days
 * (Privacy Policy 15.6), and nobody refreshes a dump, which is kept for longer. After a restore the
 * daily looks at the channels find their latest videos again. `recaps` refers to the videos, and
 * could not be restored without them.
 */
export const WITHOUT_ROWS: readonly string[] = [
  ...['videos', 'youtube_broadcasts', 'channel_checks', 'recaps'],
];

/** A time as the names of what is stored have it: `20261224T045300Z`. */
export const stamp = (date: Date): string =>
  date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');

/**
 * The connection a PostgreSQL client tool gets: the URL without its password, which goes through
 * the environment, never argv. With the cluster's CA certificate (a file), the tool verifies the
 * server against it (verify-full), as the apps' own clients do; the URL's own sslmode would
 * otherwise win over any environment setting.
 */
export function clientToolConnection(
  databaseUrl: string,
  caFile: string | undefined,
): { dbname: string; password: string } {
  const url = new URL(databaseUrl);
  const password = decodeURIComponent(url.password);
  url.password = '';
  if (caFile) {
    url.searchParams.set('sslmode', 'verify-full');
    url.searchParams.set('sslrootcert', caFile);
  }
  return { dbname: url.toString(), password };
}

/** Runs a PostgreSQL client tool on the database. */
async function runTool(
  binary: string,
  args: string[],
  databaseUrl: string,
  caFile: string | undefined,
): Promise<void> {
  const { dbname, password } = clientToolConnection(databaseUrl, caFile);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(binary, [...args, `--dbname=${dbname}`], {
      env: { ...process.env, PGPASSWORD: password, PGCONNECT_TIMEOUT: '10' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      // The tool's own words, which never include the password.
      else reject(new Error(`${binary.split('/').pop()} exited with ${code}: ${stderr.trim()}`));
    });
  });
}

const tool = (pgBin: string | undefined, name: string) => (pgBin ? join(pgBin, name) : name);

/** Writes the CA certificate where the client tools can read it, when there is one. */
async function caFileIn(dir: string, ca: string | undefined): Promise<string | undefined> {
  if (!ca) return undefined;
  const file = join(dir, 'ca.crt');
  await writeFile(file, ca, { mode: 0o600 });
  return file;
}

/** Dumps the database to `storage` under dumps/, with its manifest of row counts. */
export async function dumpDatabase(options: {
  databaseUrl: string;
  storage: ObjectStorage;
  pgBin?: string;
  /** The cluster's CA certificate: every connection verifies the server against it. */
  ca?: string;
  now?: Date;
}): Promise<DumpManifest> {
  const now = options.now ?? new Date();
  const base = `${DUMP_PREFIX}${stamp(now)}`;
  const dir = await mkdtemp(join(tmpdir(), 'sp-dump-'));
  const sql = postgres(options.databaseUrl, {
    max: 1,
    ssl: postgresSsl(options.ca),
    onnotice: () => undefined,
  });
  try {
    const file = join(dir, 'database.dump');
    const caFile = await caFileIn(dir, options.ca);
    const tables = await sql.begin('isolation level repeatable read read only', async (tx) => {
      const [{ snapshot } = { snapshot: '' }] = await tx<{ snapshot: string }[]>`
        SELECT pg_export_snapshot() AS snapshot
      `;
      const names = await tx<{ schema: string; table: string }[]>`
        SELECT n.nspname AS schema, c.relname AS table
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind = 'r' AND n.nspname IN ${tx(COUNTED_SCHEMAS)}
        ORDER BY 1, 2
      `;
      const counted: DumpManifest['tables'] = [];
      for (const { schema, table } of names) {
        if (schema === 'public' && WITHOUT_ROWS.includes(table)) {
          counted.push({ schema, table, rows: 0 });
          continue;
        }
        const [row] = await tx<{ rows: string }[]>`
          SELECT count(*)::text AS rows FROM ${tx(schema)}.${tx(table)}
        `;
        counted.push({ schema, table, rows: Number(row?.rows ?? 0) });
      }
      // pg_dump reads the same snapshot while this transaction holds it open.
      await runTool(
        tool(options.pgBin, 'pg_dump'),
        [
          ...['--format=custom', '--compress=6', `--snapshot=${snapshot}`, `--file=${file}`],
          ...WITHOUT_ROWS.map((table) => `--exclude-table-data=public.${table}`),
        ],
        options.databaseUrl,
        caFile,
      );
      return counted;
    });
    const { size } = await stat(file);
    const manifest: DumpManifest = {
      version: 1,
      createdAt: now.toISOString(),
      dumpKey: `${base}.dump`,
      bytes: size,
      tables,
    };
    await options.storage.putFile(manifest.dumpKey, file, {
      contentType: 'application/octet-stream',
    });
    // The manifest goes last: a dump without its manifest is never taken for a finished one.
    await options.storage.put(`${base}.json`, Buffer.from(JSON.stringify(manifest, null, 2)), {
      contentType: 'application/json',
    });
    await dropOldDumps(options.storage, now);
    return manifest;
  } finally {
    await sql.end({ timeout: 5 });
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Deletes the dumps that would be older than a backup may be (Privacy Policy 20.3) before the next
 * weekly one. Only a dump that was just finished calls it, so the latest is never among them.
 */
async function dropOldDumps(storage: ObjectStorage, now: Date): Promise<void> {
  const oldest = `${DUMP_PREFIX}${stamp(new Date(now.getTime() - (BACKUP_DAYS - 7) * 86_400_000))}`;
  for (const { key } of await storage.list(DUMP_PREFIX))
    if (key < oldest) await storage.delete(key);
}

export interface DrillResult {
  ok: boolean;
  dumpKey: string;
  createdAt: string;
  database: string;
  tables: number;
  mismatches: { schema: string; table: string; expected: number; found: number | null }[];
}

/**
 * Restores the latest finished dump into a new scratch database on the server at `adminUrl` (a
 * role that may create databases), counts every table the manifest lists, and drops the scratch
 * database unless `keep`.
 */
export async function restoreDrill(options: {
  adminUrl: string;
  storage: ObjectStorage;
  pgBin?: string;
  /** The cluster's CA certificate: every connection verifies the server against it. */
  ca?: string;
  keep?: boolean;
}): Promise<DrillResult> {
  const manifests = (await options.storage.list(DUMP_PREFIX)).filter((o) =>
    o.key.endsWith('.json'),
  );
  const latest = manifests.at(-1);
  if (!latest) throw new Error('no finished dump to restore');
  const manifest = JSON.parse(
    (await options.storage.get(latest.key)).toString('utf8'),
  ) as DumpManifest;

  const database = `restore_drill_${stamp(new Date()).toLowerCase()}_${randomBytes(3).toString('hex')}`;
  const scratchUrl = new URL(options.adminUrl);
  scratchUrl.pathname = `/${database}`;
  const ssl = postgresSsl(options.ca);
  const admin = postgres(options.adminUrl, { max: 1, ssl, onnotice: () => undefined });
  const dir = await mkdtemp(join(tmpdir(), 'sp-drill-'));
  try {
    const file = join(dir, 'database.dump');
    const caFile = await caFileIn(dir, options.ca);
    await options.storage.getToFile(manifest.dumpKey, file);
    await admin.unsafe(`CREATE DATABASE "${database}" TEMPLATE template0`);
    await runTool(
      tool(options.pgBin, 'pg_restore'),
      ['--no-owner', '--no-privileges', '--exit-on-error', file],
      scratchUrl.toString(),
      caFile,
    );
    const scratch = postgres(scratchUrl.toString(), { max: 1, ssl, onnotice: () => undefined });
    const mismatches: DrillResult['mismatches'] = [];
    try {
      for (const { schema, table, rows } of manifest.tables) {
        let found: number | null;
        try {
          const [row] = await scratch<{ rows: string }[]>`
            SELECT count(*)::text AS rows FROM ${scratch(schema)}.${scratch(table)}
          `;
          found = Number(row?.rows ?? 0);
        } catch {
          found = null;
        }
        if (found !== rows) mismatches.push({ schema, table, expected: rows, found });
      }
    } finally {
      await scratch.end({ timeout: 5 });
    }
    return {
      ok: mismatches.length === 0 && manifest.tables.length > 0,
      dumpKey: manifest.dumpKey,
      createdAt: manifest.createdAt,
      database,
      tables: manifest.tables.length,
      mismatches,
    };
  } finally {
    if (!options.keep) {
      await admin
        .unsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
        .catch(() => undefined);
    }
    await admin.end({ timeout: 5 });
    await rm(dir, { recursive: true, force: true });
  }
}

/** The weekly dump, Sundays at 02:23 UTC. */
export const weeklyDumpJob = (options: {
  databaseUrl: string;
  storage: ObjectStorage;
  pgBin?: string;
  ca?: string;
}) =>
  defineJob<Record<string, never>>({
    name: 'weekly-dump',
    cron: '23 2 * * 0',
    retryLimit: 3,
    retryDelaySeconds: 600,
    expireInSeconds: 3600,
    handler: async (_payload, context) => {
      const manifest = await dumpDatabase(options);
      context.log.info(
        { dumpKey: manifest.dumpKey, bytes: manifest.bytes, tables: manifest.tables.length },
        'database dumped',
      );
    },
  });
