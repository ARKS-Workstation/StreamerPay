import { missingLinks } from '@sp/db';
import type postgres from 'postgres';

/**
 * What the replay tests share: an order that can be played again, a search of everything kept, who
 * became active, and which links the dashboards said were missing.
 */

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

/** Who has become active, by the row of their account and its one event, which agree. */
export async function activations(
  sql: postgres.Sql,
): Promise<{ who: string; since: Date; source: string }[]> {
  const rows = await sql<{ who: string; since: Date; source: string }[]>`
    SELECT c.handle AS who, c.activated_at AS since, f.source
    FROM creators c
    FULL JOIN (SELECT * FROM funnel_events WHERE event = 'creator.activated') f
      ON f.subject_id = c.id AND f.occurred_at = c.activated_at
    WHERE c.activated_at IS NOT NULL OR f.id IS NOT NULL
    ORDER BY c.handle
  `;
  return [...rows];
}

/** When a card for a missing link was up (10.4), in minutes; it still is without a `to`. */
export interface CardTimes {
  from: number;
  to?: number;
}

/**
 * Looks at the cards for missing links on every dashboard at `now`, and puts down in `cards` which
 * came and went, by the ID of the stream or the video.
 */
export async function noteCards(
  sql: postgres.Sql,
  cards: Map<string, CardTimes>,
  { now, minute }: { now: Date; minute: number },
): Promise<void> {
  const creators = await sql<{ id: string }[]>`SELECT id FROM creators`;
  const each = creators.map(({ id }) => missingLinks(sql, { creatorId: id, now, limit: 100 }));
  const up = (await Promise.all(each)).flatMap(({ missing }) => missing.map(({ id }) => id));
  for (const id of up) cards.set(id, { from: cards.get(id)?.from ?? minute });
  for (const [id, card] of cards) if (!up.includes(id)) card.to ??= minute;
}

/** Nobody is active, for the next replay. */
export async function forgetActivations(sql: postgres.Sql): Promise<void> {
  await sql.begin(async (tx) => {
    // Not even the owner of a table that is only added to can empty it otherwise.
    await tx`SET LOCAL session_replication_role = replica`;
    await tx`DELETE FROM funnel_events`;
    await tx`UPDATE creators SET activated_at = NULL`;
  });
}
