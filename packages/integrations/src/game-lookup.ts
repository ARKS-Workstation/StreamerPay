import { igdb, type IgdbGame, type IgdbSettings } from './igdb';
import { twitchAppToken, type CallOptions } from './twitch-app';
import { twitchHelix, type HelixGame, type TwitchHelixSettings } from './twitch-helix';

/**
 * Finds a game's IGDB entry and its Twitch category, which only one of the two sites may have yet:
 * a category appears some time after the entry it is made from (plan 10.1).
 */
export interface GameEntry {
  igdb: IgdbGame | null;
  category: HelixGame | null;
}

export interface GameLookup {
  /** What there is under a name: IGDB's closest matches first, then a category of just that name. */
  byName(name: string, options?: CallOptions): Promise<GameEntry[]>;
  /** What these two IDs stand for; null for one that is not given, or that nobody has. */
  byIds(
    ids: { igdbId: number | null; twitchCategoryId: string | null },
    options?: CallOptions,
  ): Promise<GameEntry>;
}

export function gameLookup(settings: TwitchHelixSettings & IgdbSettings): GameLookup {
  const token = twitchAppToken(settings);
  const helix = twitchHelix(settings, token);
  const games = igdb(settings, token);
  return {
    async byName(name, options) {
      const found = await games.search(name, options);
      const igdbIds = found.map(({ id }) => id);
      const categories = await helix.games({ names: [name.trim()], igdbIds }, options);
      const entries: GameEntry[] = found.map((game) => ({
        igdb: game,
        category: categories.find(({ igdbId }) => igdbId === game.id) ?? null,
      }));
      const others = categories.filter(({ igdbId }) => !igdbIds.some((id) => id === igdbId));
      return [...entries, ...others.map((category) => ({ igdb: null, category }))];
    },
    async byIds({ igdbId, twitchCategoryId }, options) {
      const [game, categories] = await Promise.all([
        igdbId === null ? null : games.game(igdbId, options),
        twitchCategoryId === null ? [] : helix.games({ ids: [twitchCategoryId] }, options),
      ]);
      return { igdb: game, category: categories[0] ?? null };
    },
  };
}
