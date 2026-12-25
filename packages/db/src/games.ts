import { terms } from '@sp/config';
import type { TextKitFor } from '@sp/domain';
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
  /** The 3:4 store card picture; null until the game's art exists (M1a.40). */
  capsule: GamePicture | null;
}

/** A picture of a game: its file in the public `assets` bucket and what it shows. */
export interface GamePicture {
  file: string;
  alt: string;
}

/** A trailer always has a still to show before it plays, and captions (design 11). */
export interface GameTrailer extends GamePicture {
  poster: string;
  captions: string;
}

/** What a computer needs to run a game; null where its team has not said yet. */
export interface GameRequirements {
  platform: 'windows' | 'mac';
  level: 'minimum' | 'recommended';
  os: string;
  processor: string | null;
  memory: string | null;
  graphics: string | null;
  storage: string | null;
}

/** Everything a game's own page shows (design 7.3 Game page). */
export interface StoreGamePage extends Omit<StoreGame, 'status'> {
  /** A retired game keeps its page, so a link in an old video still leads somewhere (P13). */
  status: StoreGame['status'] | 'retired';
  pitch: string;
  genres: string[];
  features: string[];
  contentDescriptors: string[];
  credit: string;
  requirements: GameRequirements[];
  keyArt: GamePicture | null;
  screenshots: GamePicture[];
  trailer: GameTrailer | null;
}

const storeRank = (slug: string): number => {
  const at = terms.games.findIndex((game) => game.slug === slug);
  return at === -1 ? terms.games.length : at;
};

/**
 * The order the store shows its games in. Seeded in one statement, they share a creation time, so
 * it comes from the terms.
 */
export const byStoreOrder = (a: { slug: string }, b: { slug: string }): number =>
  storeRank(a.slug) - storeRank(b.slug);

/** Before launch a game shows "Coming soon" and "Notify me" in place of its price. */
export const isPreLaunch = (game: Pick<StoreGamePage, 'status'>): boolean =>
  game.status === 'announced' || game.status === 'playtest';

/** Sold from its launch until it leaves the store. */
export const isOnSale = (game: Pick<StoreGamePage, 'status'>): boolean => game.status === 'on_sale';

/**
 * SQL that is true when a stream or a video about the game with this ID could sell it: it was on
 * sale by then. Without a game, any that was will do.
 */
export const couldSell = (
  sql: postgres.Sql | postgres.TransactionSql,
  { gameId, at }: { gameId: string; at: string },
) => sql`EXISTS (
  SELECT FROM games sold WHERE sold.status = 'on_sale' AND sold.notify_closed_at <= ${sql(at)}
    AND (${sql(gameId)} IS NULL OR sold.id = ${sql(gameId)})
)`;

/** Whether the game that goes by `slug` is sold now; not, when there is no such game. */
export async function gameOnSale(
  sql: postgres.Sql | postgres.TransactionSql,
  slug: string,
): Promise<boolean> {
  const [game] = await sql<Pick<StoreGamePage, 'status'>[]>`
    SELECT status FROM games WHERE slug = ${slug}
  `;
  return game !== undefined && isOnSale(game);
}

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
      capsule: GamePicture | null;
    }[]
  >`
    SELECT slug, title, status, list_price_cents::text AS "listPriceCents", platforms,
      (SELECT jsonb_build_object('file', m.file, 'alt', m.alt) FROM game_media m
        WHERE m.game_id = games.id AND m.kind = 'capsule') AS capsule
    FROM games
    WHERE status <> 'retired'
    ORDER BY slug
  `;
  return rows
    .map((row) => ({ ...row, listPriceCents: BigInt(row.listPriceCents) }))
    .sort(byStoreOrder);
}

/**
 * The games a creator has had for free: a creator copy, a playtest build or a review licence. One
 * we took back counts as well, since what they made with it is still about a free game (Creator
 * Terms 19.4).
 */
export async function freeCopies(
  sql: postgres.Sql | postgres.TransactionSql,
  creatorId: string,
): Promise<Set<string>> {
  const rows = await sql<{ slug: string }[]>`
    SELECT DISTINCT g.slug
    FROM entitlements e
    JOIN creators c ON c.user_id = e.user_id
    JOIN games g ON g.id = e.game_id
    WHERE c.id = ${creatorId} AND e.kind <> 'purchase'
  `;
  return new Set(rows.map((row) => row.slug));
}

/**
 * What the texts to paste with a game are written for (9.9); `free` is what `freeCopies` gives, and
 * `origin` our own address.
 */
export const textKitFor = (
  game: Pick<StoreGame, 'slug' | 'title' | 'status'>,
  { code, free, origin }: { code: string; free: ReadonlySet<string>; origin: string },
): TextKitFor => ({
  game,
  code,
  origin,
  preLaunch: isPreLaunch(game),
  cheaper: terms.code_discount_bps > 0,
  freeCopy: free.has(game.slug),
});

type MediaRow = GameTrailer & { kind: 'key_art' | 'capsule' | 'screenshot' | 'trailer' };

/** One game by its slug, whatever its status, or null when there is none. */
export async function getStoreGame(
  sql: postgres.Sql | postgres.TransactionSql,
  slug: string,
): Promise<StoreGamePage | null> {
  const [row] = await sql<
    (Omit<StoreGamePage, 'listPriceCents' | 'capsule' | 'keyArt' | 'screenshots' | 'trailer'> & {
      listPriceCents: string;
      media: MediaRow[];
    })[]
  >`
    SELECT slug, title, status, list_price_cents::text AS "listPriceCents", platforms, pitch,
      genres, features, content_descriptors AS "contentDescriptors", credit,
      (SELECT coalesce(jsonb_agg(to_jsonb(r) - 'game_id' ORDER BY r.platform DESC, r.level), '[]')
        FROM game_requirements r WHERE r.game_id = games.id) AS requirements,
      (SELECT coalesce(jsonb_agg(jsonb_build_object('kind', m.kind, 'file', m.file, 'alt', m.alt,
          'poster', m.poster, 'captions', m.captions) ORDER BY m.position), '[]')
        FROM game_media m WHERE m.game_id = games.id) AS media
    FROM games
    WHERE slug = ${slug}
  `;
  if (!row) return null;
  const { media, listPriceCents, ...game } = row;
  const one = (kind: MediaRow['kind']) => media.find((m) => m.kind === kind);
  const picture = (row: MediaRow | undefined): GamePicture | null =>
    row ? { file: row.file, alt: row.alt } : null;
  const trailer = one('trailer');
  return {
    ...game,
    listPriceCents: BigInt(listPriceCents),
    capsule: picture(one('capsule')),
    keyArt: picture(one('key_art')),
    screenshots: media
      .filter((m) => m.kind === 'screenshot')
      .map(({ file, alt }) => ({ file, alt })),
    trailer: trailer
      ? {
          file: trailer.file,
          alt: trailer.alt,
          poster: trailer.poster,
          captions: trailer.captions,
        }
      : null,
  };
}

/** What a game in the store needs to run, for the help page that lists them all (plan 14.1). */
export type GameNeeds = Pick<StoreGamePage, 'slug' | 'title' | 'status' | 'requirements'>;

/** The requirements of every game in the store, in the store's order. */
export async function listGameNeeds(
  sql: postgres.Sql | postgres.TransactionSql,
): Promise<GameNeeds[]> {
  const rows = await sql<GameNeeds[]>`
    SELECT slug, title, status,
      (SELECT coalesce(jsonb_agg(to_jsonb(r) - 'game_id' ORDER BY r.platform DESC, r.level), '[]')
        FROM game_requirements r WHERE r.game_id = games.id) AS requirements
    FROM games
    WHERE status <> 'retired'
    ORDER BY slug
  `;
  return [...rows].sort(byStoreOrder);
}
