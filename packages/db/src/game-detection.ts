import { isDeepStrictEqual } from 'node:util';

import { terms } from '@sp/config';
import type postgres from 'postgres';

import { withAudit } from './audit';

/**
 * How a game's Twitch streams are found (plan 10.1): by its category, which Twitch makes from its
 * IGDB entry, and by what it is called in stream titles. And how a series of it ends: with its last
 * chapter (11.4). The founders set all of it on the console's Games page, once it is known.
 */
export interface GameDetection {
  slug: string;
  title: string;
  igdbId: number | null;
  twitchCategoryId: string | null;
  streamNames: string[];
  /** What the game itself calls its last chapter (8.2). */
  lastChapter: string | null;
}

/** Every game, retired ones too, in the order of the terms. */
export async function listGameDetection(
  sql: postgres.Sql | postgres.TransactionSql,
): Promise<GameDetection[]> {
  const rows = await sql<(Omit<GameDetection, 'igdbId'> & { igdbId: string | null })[]>`
    SELECT slug, title, igdb_id AS "igdbId", twitch_category_id AS "twitchCategoryId",
           stream_names AS "streamNames", last_chapter AS "lastChapter"
    FROM games
    ORDER BY array_position(${terms.games.map(({ slug }) => slug)}::text[], slug), slug
  `;
  return rows.map((row) => ({ ...row, igdbId: row.igdbId === null ? null : Number(row.igdbId) }));
}

/** What a founder sets. */
export type GameDetectionSettings = Pick<
  GameDetection,
  'igdbId' | 'twitchCategoryId' | 'streamNames' | 'lastChapter'
>;

export type GameDetectionProblem = 'unknown_game' | 'igdb_taken' | 'category_taken' | 'unchanged';

export class GameDetectionError extends Error {
  constructor(
    readonly code: GameDetectionProblem,
    message: string,
  ) {
    super(message);
    this.name = 'GameDetectionError';
  }
}

/**
 * The game that these settings are for, once nothing stands in their way: an ID belongs to one
 * game, and they are not what the game has already. Throws a `GameDetectionError` otherwise.
 */
export function checkGameDetection(
  games: readonly GameDetection[],
  slug: string,
  settings: GameDetectionSettings,
): GameDetection {
  const { igdbId, twitchCategoryId } = settings;
  const game = games.find((one) => one.slug === slug);
  if (!game) throw new GameDetectionError('unknown_game', 'There is no such game.');
  for (const other of games) {
    if (other === game) continue;
    if (igdbId !== null && other.igdbId === igdbId) {
      throw new GameDetectionError('igdb_taken', `${other.title} has this IGDB ID.`);
    }
    if (twitchCategoryId !== null && other.twitchCategoryId === twitchCategoryId) {
      throw new GameDetectionError('category_taken', `${other.title} has this category.`);
    }
  }
  if (isDeepStrictEqual({ ...game, ...settings }, game)) {
    throw new GameDetectionError('unchanged', 'Nothing has changed.');
  }
  return game;
}

/** Sets what a founder has typed for a game, audited; a `GameDetectionError` says why it cannot. */
export async function setGameDetection(
  sql: postgres.Sql,
  slug: string,
  settings: GameDetectionSettings,
  { founderId, reason, now = new Date() }: { founderId: string; reason: string; now?: Date },
): Promise<void> {
  const entry = {
    actor: `founder:${founderId}`,
    action: 'game.set_detection',
    entity: `game:${slug}`,
    reason,
    now,
  };
  await withAudit(sql, entry, async (tx) => {
    // All of them held, so that two founders cannot give two games the same ID.
    await tx`SELECT FROM games ORDER BY slug FOR NO KEY UPDATE`;
    const game = checkGameDetection(await listGameDetection(tx), slug, settings);
    const { igdbId, twitchCategoryId, streamNames, lastChapter } = settings;
    await tx`
      UPDATE games
      SET igdb_id = ${igdbId}, twitch_category_id = ${twitchCategoryId},
          stream_names = ${streamNames}::text[], last_chapter = ${lastChapter}
      WHERE slug = ${slug}
    `;
    const { slug: _slug, title: _title, ...before } = game;
    const after = { igdbId, twitchCategoryId, streamNames, lastChapter };
    return { before, after, result: undefined };
  });
}
