import { terms } from '@sp/config';
import type postgres from 'postgres';

/**
 * The games as the store shows them (plan 9.1, design 7.2 Game card): every game not retired, in
 * the order the terms list them (horror, cozy, SZR), any other game after them by slug. Prices are
 * the list price in cents; the title is the display name, which may change while the slug never
 * does (P13).
 */
export interface StoreGame {
  slug: string;
  title: string;
  status: 'announced' | 'playtest' | 'on_sale';
  listPriceCents: bigint;
  platforms: ('windows' | 'mac')[];
}

/** Before launch a game shows "Coming soon" and "Notify me" in place of its price. */
export const isPreLaunch = (game: Pick<StoreGame, 'status'>): boolean => game.status !== 'on_sale';

export async function listStoreGames(
  sql: postgres.Sql | postgres.TransactionSql,
): Promise<StoreGame[]> {
  const rows = await sql<
    {
      slug: string;
      title: string;
      status: StoreGame['status'];
      listPriceCents: string;
      platforms: StoreGame['platforms'];
    }[]
  >`
    SELECT slug, title, status, list_price_cents::text AS "listPriceCents", platforms
    FROM games
    WHERE status <> 'retired'
    ORDER BY slug
  `;
  // Seeded in one statement, the games share a creation time: their order comes from the terms.
  const rank = (slug: string) => {
    const at = terms.games.findIndex((game) => game.slug === slug);
    return at === -1 ? terms.games.length : at;
  };
  return rows
    .map((row) => ({ ...row, listPriceCents: BigInt(row.listPriceCents) }))
    .sort((a, b) => rank(a.slug) - rank(b.slug));
}
