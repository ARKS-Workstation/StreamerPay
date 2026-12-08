import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { useMigratedDatabase } from './test-helpers.js';

import * as schema from './schema/index.js';

/** PostgreSQL type names (information_schema.columns.udt_name) for each Drizzle column type. */
const UDT: Record<string, string> = {
  PgUUID: 'uuid',
  PgText: 'text',
  PgTimestamp: 'timestamptz',
  PgBoolean: 'bool',
  PgArray: '_text',
  PgBigInt64: 'int8',
  PgBigInt53: 'int8',
  PgInteger: 'int4',
  PgSmallInt: 'int2',
  PgNumeric: 'numeric',
  PgJsonb: 'jsonb',
  PgDateString: 'date',
  PgDate: 'date',
};

const tables: PgTable[] = Object.values(schema as Record<string, unknown>).filter(
  (value): value is PgTable => value instanceof PgTable,
);

describe('Drizzle definitions match the migrated database', () => {
  const db = useMigratedDatabase();

  it('cover every table the migrations create', async () => {
    const rows = await db.sql<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables
      WHERE schemaname = 'public' AND tablename <> 'schema_migrations'
      ORDER BY tablename
    `;
    const defined = tables.map((t) => getTableConfig(t).name).sort();
    expect(defined).toEqual(rows.map((r) => r.tablename));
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
            c.columnType === 'PgCustomColumn'
              ? c.getSQLType()
              : (UDT[c.columnType] ?? c.columnType),
        }))
        .sort((a, b) => a.column_name.localeCompare(b.column_name));
      expect(columns).toEqual(expected);
    },
  );
});
