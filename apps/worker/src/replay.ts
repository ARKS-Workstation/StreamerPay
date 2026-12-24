import type postgres from 'postgres';

/** What the replay tests share: an order that can be played again, and a search of everything kept. */

/** A seeded generator (mulberry32), so that an order that failed can be replayed. */
export function seeded(seed: number): () => number {
  let state = seed * 0x9e3779b1;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** The search below, once for each database: which tables there are does not change in a test. */
const searches = new WeakMap<postgres.Sql, Promise<string>>();

async function searchOf(sql: postgres.Sql): Promise<string> {
  const tables = await sql<{ name: string }[]>`
    SELECT quote_ident(table_schema) || '.' || quote_ident(table_name) AS name
    FROM information_schema.tables
    WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')
  `;
  const each = tables.map(
    ({ name }) => `SELECT w AS word, '${name}' AS name FROM unnest($1::text[]) w
      WHERE EXISTS (SELECT 1 FROM ${name} t WHERE position(w IN t::text) > 0)`,
  );
  return each.join(' UNION ALL ');
}

/** The tables each of these words is in, of every schema, the job queue's included. */
export async function tablesByWord(
  sql: postgres.Sql,
  words: readonly string[],
): Promise<Map<string, string[]>> {
  const search = searches.get(sql) ?? searchOf(sql);
  searches.set(sql, search);
  const found = await sql.unsafe<{ word: string; name: string }[]>(await search, [[...words]], {
    prepare: true,
  });
  const tables = new Map<string, string[]>();
  for (const { word, name } of found) tables.set(word, [...(tables.get(word) ?? []), name]);
  return tables;
}

/** Where any of these words is. */
export async function tablesHolding(
  sql: postgres.Sql,
  words: readonly string[],
): Promise<string[]> {
  return [...new Set([...(await tablesByWord(sql, words)).values()].flat())];
}
