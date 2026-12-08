import { randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, inject } from 'vitest';

import './provided-context.js';

export interface TestDatabase {
  /** Connection URL of this test file's own database. */
  url: string;
  /** Superuser client connected to this test file's own database. */
  sql: postgres.Sql;
}

function withDatabase(adminUrl: string, database: string): string {
  const url = new URL(adminUrl);
  url.pathname = `/${database}`;
  return url.toString();
}

/** Creates a fresh, empty database in the test cluster and returns a way to drop it. */
export async function createTestDatabase(
  adminUrl: string = inject('pgAdminUrl'),
): Promise<TestDatabase & { drop: () => Promise<void> }> {
  const name = `sp_test_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(adminUrl, { max: 1, onnotice: () => undefined });
  try {
    await admin.unsafe(`CREATE DATABASE "${name}" TEMPLATE template0`);
  } finally {
    await admin.end();
  }

  const url = withDatabase(adminUrl, name);
  const sql = postgres(url, { max: 4, onnotice: () => undefined });

  return {
    url,
    sql,
    drop: async () => {
      await sql.end();
      const dropper = postgres(adminUrl, { max: 1, onnotice: () => undefined });
      try {
        await dropper.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      } finally {
        await dropper.end();
      }
    },
  };
}

/**
 * Time allowed for a hook or test that creates, migrates or drops a database. Every test file
 * migrates its own database at the same time, and the migrations queue on the cluster-wide roles,
 * so on a slow CI runner one file can wait for several others; Vitest's 10-second default was
 * not always enough. Folder projects do not inherit a root `hookTimeout`, so hooks pass it.
 */
export const DATABASE_HOOK_TIMEOUT_MS = 60_000;

/**
 * Gives the calling test file its own fresh database for all its tests, dropped afterwards.
 * Read `.sql` and `.url` inside tests or hooks, not at module load.
 */
export function useTestDatabase(): TestDatabase {
  let current: (TestDatabase & { drop: () => Promise<void> }) | undefined;

  beforeAll(async () => {
    current = await createTestDatabase();
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await current?.drop();
    current = undefined;
  }, DATABASE_HOOK_TIMEOUT_MS);

  const missing = (): never => {
    throw new Error('The test database is only available inside tests and hooks');
  };

  return {
    get url() {
      return current?.url ?? missing();
    },
    get sql() {
      return current?.sql ?? missing();
    },
  };
}
