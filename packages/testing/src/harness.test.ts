import { describe, expect, inject, it } from 'vitest';

import { createTestDatabase, useTestDatabase } from './database.js';

describe('test database harness', () => {
  const db = useTestDatabase();

  it('runs PostgreSQL 16', async () => {
    const [row] = await db.sql<{ server_version_num: string }[]>`SHOW server_version_num`;
    expect(Number(row?.server_version_num)).toBeGreaterThanOrEqual(160000);
    expect(Number(row?.server_version_num)).toBeLessThan(170000);
  });

  it('can create the btree_gist and pgcrypto extensions the schema needs', async () => {
    await db.sql`CREATE EXTENSION IF NOT EXISTS btree_gist`;
    await db.sql`CREATE EXTENSION IF NOT EXISTS pgcrypto`;
    const rows = await db.sql<{ extname: string }[]>`
      SELECT extname FROM pg_extension WHERE extname IN ('btree_gist', 'pgcrypto') ORDER BY extname
    `;
    expect(rows.map((r) => r.extname)).toEqual(['btree_gist', 'pgcrypto']);
  });

  it('gives each caller a separate, empty database that is dropped afterwards', async () => {
    const other = await createTestDatabase(inject('pgAdminUrl'));
    try {
      await db.sql`CREATE TABLE only_in_first (id int)`;
      const [found] = await other.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = 'only_in_first'
      `;
      expect(found?.n).toBe(0);
      expect(other.url).not.toBe(db.url);
    } finally {
      await other.drop();
    }

    const admin = await createTestDatabase(inject('pgAdminUrl'));
    try {
      const name = new URL(other.url).pathname.slice(1);
      const [exists] = await admin.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_database WHERE datname = ${name}
      `;
      expect(exists?.n).toBe(0);
    } finally {
      await admin.drop();
    }
  });
});
