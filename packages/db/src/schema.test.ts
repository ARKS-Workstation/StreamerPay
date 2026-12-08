import { useTestDatabase } from '@sp/testing';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { beforeAll, describe, expect, it } from 'vitest';

import { migrate } from './migrate.js';
import * as schema from './schema/index.js';

const tables: PgTable[] = Object.values(schema as Record<string, unknown>).filter(
  (value): value is PgTable => value instanceof PgTable,
);

describe('Drizzle definitions match the migrated database', () => {
  const db = useTestDatabase();

  beforeAll(async () => {
    await migrate(db.url);
  });

  it.each(tables.map((table) => [getTableConfig(table).name, table] as const))(
    '%s has the same columns, types and nullability',
    async (name, table) => {
      const columns = await db.sql<
        { column_name: string; is_nullable: string; udt_name: string }[]
      >`
        SELECT column_name, is_nullable, udt_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = ${name} ORDER BY column_name
      `;
      const expected = getTableConfig(table)
        .columns.map((c) => ({
          column_name: c.name,
          is_nullable: c.notNull ? 'NO' : 'YES',
          udt_name:
            {
              PgUUID: 'uuid',
              PgText: 'text',
              PgTimestamp: 'timestamptz',
              PgBoolean: 'bool',
              PgArray: '_text',
            }[c.columnType] ?? c.columnType,
        }))
        .sort((a, b) => a.column_name.localeCompare(b.column_name));
      expect(columns).toEqual(expected);
    },
  );
});
