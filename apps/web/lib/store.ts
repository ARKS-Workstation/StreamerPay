import { gameTerms, terms, type GameTerms } from '@sp/config';
import { getStoreGame, type StoreGamePage } from '@sp/db';
import { readGameSlug } from '@sp/domain';
import { cache } from 'react';

import { webSql } from './db';

/** A game the store sells: its row, and its terms from config. */
export interface SoldGame {
  game: StoreGamePage;
  terms: Readonly<GameTerms>;
}

/**
 * The game an address names, or null when there is none, read once per request however many parts
 * of the page ask. A slug may be typed in capitals.
 */
export const soldGame = cache(async (rawSlug: string): Promise<SoldGame | null> => {
  const slug = readGameSlug(rawSlug);
  if (!slug || !terms.games.some((game) => game.slug === slug)) return null;
  const game = await getStoreGame(webSql(), slug);
  return game && { game, terms: gameTerms(slug) };
});
