import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { migrate, pgConnection, postgresSsl } from '@sp/db';
import { localDirectoryStorage } from '@sp/integrations';
import { DATABASE_HOOK_TIMEOUT_MS, DEFAULT_PG_BIN, useTlsCluster } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { clientToolConnection, dumpDatabase, restoreDrill } from './backup';
import { createBoss } from './queue';

const quiet = () => undefined;

/**
 * The managed cluster's URL (`sslmode=require`) and its CA certificate, against a server whose
 * certificate a private CA signed, as DigitalOcean's is (plan 3.6, M0 review).
 */
describe('TLS to PostgreSQL with the cluster CA', () => {
  const tls = useTlsCluster();
  let dir: string;
  const pgBin = process.env.PG_BIN ?? DEFAULT_PG_BIN;

  beforeAll(async () => {
    await migrate(tls.url, undefined, { ca: tls.caCert });
    dir = await mkdtemp(join(tmpdir(), 'sp-tls-test-'));
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('postgres.js verifies the server against the CA, and refuses one another CA signed', async () => {
    const sql = postgres(tls.url, { max: 1, ssl: postgresSsl(tls.caCert), onnotice: quiet });
    const [row] = await sql<{ ssl: boolean }[]>`
      SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()
    `;
    await sql.end();
    expect(row?.ssl).toBe(true);

    const wrong = postgres(tls.url, {
      max: 1,
      ssl: postgresSsl(tls.wrongCaCert),
      connect_timeout: 5,
      onnotice: quiet,
    });
    await expect(wrong`SELECT 1`).rejects.toThrow(/certificate/i);
    await wrong.end();
  });

  it('migrations refuse a server the CA did not sign', async () => {
    await expect(migrate(tls.url, undefined, { ca: tls.wrongCaCert })).rejects.toThrow(
      /certificate/i,
    );
  });

  it('pg-boss starts on the managed URL as bound, verifying with the CA', async () => {
    const boss = createBoss(tls.url, { pgOptions: '-c role=sp_app', ca: tls.caCert });
    boss.on('error', quiet);
    await boss.start();
    try {
      const sql = postgres(tls.url, { max: 1, ssl: postgresSsl(tls.caCert), onnotice: quiet });
      const rows = await sql<{ ssl: boolean }[]>`
        SELECT s.ssl FROM pg_stat_ssl s JOIN pg_stat_activity a USING (pid)
        WHERE a.application_name = 'streamerpay-worker'
      `;
      await sql.end();
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.ssl)).toBe(true);
    } finally {
      await boss.stop({ graceful: false });
    }
  });

  it('pg-boss reads sslmode=require as libpq does when no CA is bound (encrypted, not verified)', async () => {
    // node-postgres alone reads require as verify-full, so the managed URL failed to start.
    const boss = createBoss(tls.url, { pgOptions: '-c role=sp_app' });
    boss.on('error', quiet);
    await boss.start();
    await boss.stop({ graceful: false });
  });

  it('pg-boss refuses a server the CA did not sign', async () => {
    const boss = createBoss(tls.url, { pgOptions: '-c role=sp_app', ca: tls.wrongCaCert });
    boss.on('error', quiet);
    await expect(boss.start()).rejects.toThrow(/certificate/i);
    await boss.stop({ graceful: false }).catch(quiet);
  });

  it('the weekly dump and the restore drill verify the server with the CA (pg_dump verify-full)', async () => {
    const storage = localDirectoryStorage(join(dir, 'backups'));
    const manifest = await dumpDatabase({ databaseUrl: tls.url, storage, pgBin, ca: tls.caCert });
    expect(manifest.tables.length).toBeGreaterThan(10);
    const drill = await restoreDrill({ adminUrl: tls.url, storage, pgBin, ca: tls.caCert });
    expect(drill.mismatches).toEqual([]);
    expect(drill.ok).toBe(true);
  }, 120_000);

  it('hands the client tools verify-full with the CA file, and keeps the password out of argv', () => {
    const { dbname, password } = clientToolConnection(
      'postgres://backup:p%40ss@db.example:25060/app?sslmode=require',
      '/tmp/ca.crt',
    );
    const url = new URL(dbname);
    expect(password).toBe('p@ss');
    expect(url.password).toBe('');
    expect(url.searchParams.get('sslmode')).toBe('verify-full');
    expect(url.searchParams.get('sslrootcert')).toBe('/tmp/ca.crt');
    // Without a CA the URL's own sslmode stands.
    const plain = new URL(
      clientToolConnection('postgres://backup:x@db.example/app?sslmode=require', undefined).dbname,
    );
    expect(plain.searchParams.get('sslmode')).toBe('require');
    expect(plain.searchParams.has('sslrootcert')).toBe(false);
  });
});

describe('pgConnection (node-postgres settings from the URL)', () => {
  const url = 'postgres://app:secret@db.example:25060/app';
  it.each([
    ['', undefined],
    ['?sslmode=disable', undefined],
    ['?sslmode=prefer', { rejectUnauthorized: false }],
    ['?sslmode=require', { rejectUnauthorized: false }],
    ['?sslmode=verify-ca', { rejectUnauthorized: true }],
    ['?sslmode=verify-full', { rejectUnauthorized: true }],
  ])('%s', (query, ssl) => {
    const connection = pgConnection(`${url}${query}`);
    expect(connection.connectionString).toBe(url);
    expect(connection.ssl).toEqual(ssl);
  });

  it('verifies against the CA whatever the URL says', () => {
    const ca = '-----BEGIN CERTIFICATE-----\nAA\n-----END CERTIFICATE-----';
    for (const query of ['', 'sslmode=require&', 'sslmode=disable&']) {
      const connection = pgConnection(`${url}?${query}application_name=x`, ca);
      expect(connection.ssl).toEqual({ ca, rejectUnauthorized: true });
      expect(new URL(connection.connectionString).searchParams.has('sslmode')).toBe(false);
      expect(new URL(connection.connectionString).searchParams.get('application_name')).toBe('x');
    }
  });
});
