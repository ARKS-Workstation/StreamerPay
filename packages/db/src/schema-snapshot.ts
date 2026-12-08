import type postgres from 'postgres';

/**
 * A normalized description of everything the migrations create in the public schema, so a test can
 * compare a fresh `pnpm db:migrate` against the committed `schema-snapshot.json` and any change to
 * tables, constraints, indexes, triggers, functions or grants shows up in review.
 */
export interface SchemaSnapshot {
  tables: Record<
    string,
    { columns: string[]; constraints: string[]; indexes: string[]; triggers: string[] }
  >;
  functions: string[];
  grants: string[];
}

export async function schemaSnapshot(sql: postgres.Sql): Promise<SchemaSnapshot> {
  const columns = await sql<{ table: string; line: string }[]>`
    SELECT c.table_name AS table,
      c.column_name || ' ' || c.udt_name || CASE WHEN c.is_nullable = 'NO' THEN ' not null' ELSE '' END
        || coalesce(' default ' || c.column_default, '') AS line
    FROM information_schema.columns c
    WHERE c.table_schema = 'public' AND c.table_name <> 'schema_migrations'
    ORDER BY c.table_name, c.ordinal_position
  `;
  const constraints = await sql<{ table: string; line: string }[]>`
    SELECT t.relname AS table, con.conname || ': ' || pg_get_constraintdef(con.oid) AS line
    FROM pg_constraint con JOIN pg_class t ON t.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public' AND t.relname <> 'schema_migrations'
    ORDER BY t.relname, con.conname
  `;
  const indexes = await sql<{ table: string; line: string }[]>`
    SELECT tablename AS table, indexdef AS line FROM pg_indexes
    WHERE schemaname = 'public' AND tablename <> 'schema_migrations'
    ORDER BY tablename, indexname
  `;
  const triggers = await sql<{ table: string; line: string }[]>`
    SELECT t.relname AS table, pg_get_triggerdef(tg.oid) AS line
    FROM pg_trigger tg JOIN pg_class t ON t.oid = tg.tgrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public' AND NOT tg.tgisinternal
    ORDER BY t.relname, tg.tgname
  `;
  // Our own functions only; an extension's (btree_gist) belong to it.
  const functions = await sql<{ line: string }[]>`
    SELECT p.oid::regprocedure::text || ' owner=' || pg_get_userbyid(p.proowner)
      || CASE WHEN p.prosecdef THEN ' security definer' ELSE '' END
      || coalesce(' config=' || array_to_string(p.proconfig, ','), '')
      || ' acl=' || coalesce(array_to_string(ARRAY(SELECT unnest(p.proacl)::text ORDER BY 1), ','), 'default')
      || ' body=' || md5(p.prosrc) AS line
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
    ORDER BY 1
  `;
  const grants = await sql<{ line: string }[]>`
    SELECT grantee || ' ' || privilege_type || ' ' || table_name AS line
    FROM information_schema.role_table_grants
    WHERE table_schema = 'public' AND grantee IN ('sp_app', 'sp_definer', 'PUBLIC')
    UNION ALL
    SELECT grantee || ' ' || privilege_type || ' ' || table_name || '(' || column_name || ')'
    FROM information_schema.column_privileges
    WHERE table_schema = 'public' AND grantee IN ('sp_app', 'sp_definer', 'PUBLIC')
      AND NOT EXISTS (
        SELECT 1 FROM information_schema.role_table_grants g
        WHERE g.table_schema = 'public' AND g.table_name = column_privileges.table_name
          AND g.grantee = column_privileges.grantee AND g.privilege_type = column_privileges.privilege_type
      )
    ORDER BY 1
  `;

  const tables: SchemaSnapshot['tables'] = {};
  const entry = (table: string) =>
    (tables[table] ??= { columns: [], constraints: [], indexes: [], triggers: [] });
  for (const row of columns) entry(row.table).columns.push(row.line);
  for (const row of constraints) entry(row.table).constraints.push(row.line);
  for (const row of indexes) entry(row.table).indexes.push(row.line);
  for (const row of triggers) entry(row.table).triggers.push(row.line);
  return { tables, functions: functions.map((r) => r.line), grants: grants.map((r) => r.line) };
}
