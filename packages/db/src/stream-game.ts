import type { StreamMatch, StreamSignal } from '@sp/domain';
import type postgres from 'postgres';

import { playedOnStream } from './played-on-stream';

/**
 * Which game of ours a live stream counts for, and until when (plan 9.8 to 9.11, 10.1 to 10.4). This is
 * the one place that says so: for "Live now" on a game's page, `!game`, the streamer's own page, the
 * recap and the text for a missing link.
 *
 * - **A game counts while there is a sign that it is being played.** On Twitch it is seen by the
 *   stream's category, or by the streamer's own copy, which says itself when it is played. A title is
 *   a sign only for a game that has no category yet: many leave theirs as it was and go on to
 *   something else, and some have tomorrow's game in it.
 * - **Only a sign of another game changes it, and the later one counts.** A title dates from when it
 *   began to name its game. So one that named it all along says nothing new once the game that was
 *   seen meanwhile is left.
 * - **It is on for 20 minutes after the last sign of it.** What they go on to is dropped unread when
 *   that is not ours (10.6), so the signs just stop.
 * - **What is no sign makes a stream ours, and changes no game:** the streamer's code, and the name of
 *   a game in whose category the stream is not. Such a name is a guess, where there is nothing better.
 * - **On YouTube**, which has no category for our games, the title has to name the game, or its streamer
 *   has to have said so, for as long as the stream is on. A description often has the text of our kit,
 *   whatever they play, and a game that they played last week says nothing of today.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** What sees a game being played on a stream on Twitch. */
const SEEN_BY: readonly string[] = ['category', 'played'];

/** What says for sure that a video is about our game. A description or a tag may only mention it. */
export const NAMED = ['title', 'registered'];

/** Twitch's list is read every ten minutes and runs five behind; the rest is for a slow one. */
const SEEN_WITHIN_MINUTES = 20;

/** Why a stream is ours, as `streams.evidence` keeps it: with the first time that it held. */
export interface SeenReason {
  by: StreamSignal;
  game: string | null;
  at: string;
}

/** The game that a stream counts for. */
export interface CountedGame {
  /** Its slug; null while nothing names one. */
  game: string | null;
  /** When there was last a sign that it is being played; null while it is only a guess. */
  seenAt: Date | null;
}

/** Another look at a stream of ours on Twitch. Messages may be handled late, and in any order. */
interface Look {
  creatorId: string;
  startedAt: Date;
  /** What said that it is ours at `at`. */
  match: StreamMatch;
  at: Date;
  /** What the looks before this one had come to, the last of them at `asOf`; null for the first. */
  before: (CountedGame & { asOf: Date }) | null;
  /** All their reasons, and those of this one. */
  reasons: readonly SeenReason[];
}

/** The game that a stream counts for after this look. */
export async function gameAfterLook(sql: Sql, look: Look): Promise<CountedGame> {
  const { match, at, before, reasons } = look;
  const { game } = match;
  const old: CountedGame = { game: before?.game ?? null, seenAt: before?.seenAt ?? null };
  if (game === null) return old;

  const isSeen = match.reasons.some(({ by }) => SEEN_BY.includes(by));
  const seenAt = isSeen ? await lastSeen(sql, look) : (await hasCategory(sql, game)) ? null : at;
  if (old.game === null) return { game, seenAt };
  if (old.game === game) return { game, seenAt: later(old.seenAt, seenAt) };

  const isNews = (): boolean => {
    // One guess for another, by the later title. Any sign is better than a guess.
    if (!seenAt) return !old.seenAt && before !== null && at >= before.asOf;
    if (!old.seenAt) return true;
    const wasSeen = reasons.some((one) => SEEN_BY.includes(one.by) && one.game === old.game);
    if (isSeen === wasSeen) return seenAt >= old.seenAt;
    return isSeen
      ? seenAt >= namedSince(reasons, old.game)
      : namedSince(reasons, game) > old.seenAt;
  };
  return isNews() ? { game, seenAt } : old;
}

const later = (a: Date | null, b: Date | null): Date | null =>
  a && b ? (a > b ? a : b) : (a ?? b);

/** When the stream's title began to name this game. */
const namedSince = (reasons: readonly SeenReason[], slug: string | null): Date =>
  new Date(reasons.find(({ by, game }) => by === 'name' && game === slug)?.at ?? 0);

/** While a game has a category, that says when it is on, and its name in a title does not. */
async function hasCategory(sql: Sql, slug: string): Promise<boolean> {
  const found = await sql`
    SELECT FROM games WHERE slug = ${slug} AND twitch_category_id IS NOT NULL
  `;
  return found.count > 0;
}

/** When the game was last seen: by the category it is now, and else they may have stopped since. */
async function lastSeen(sql: Sql, { creatorId, startedAt, match, at }: Look): Promise<Date> {
  if (match.reasons.some(({ by }) => by === 'category')) return at;
  const played = await playedOnStream(sql, { creatorId, from: startedAt, to: at });
  const until = played.find(({ game }) => game === match.game)?.until;
  return until && until < at ? until : at;
}

/**
 * SQL that is true for a stream on Twitch (a row of `streams`, under that name) that is on, and on
 * which the game of its row is.
 */
export const showsItsGame = (sql: Sql) => sql`(
  streams.ended_at IS NULL AND coalesce(
    streams.game_seen_at > now() - make_interval(mins => ${SEEN_WITHIN_MINUTES}::integer), false)
)`;

/**
 * The same for YouTube: `videos` is on by its broadcast `b`, and shows its game `g`. One that YouTube
 * did not show at the last look may be over.
 */
export const videoShowsItsGame = (sql: Sql) => sql`(
  b.started_at IS NOT NULL AND b.missed_at IS NULL AND EXISTS (
    SELECT FROM jsonb_array_elements(videos.evidence->'seen') AS reason
    WHERE reason->>'by' = ANY (${NAMED}) AND reason->>'game' = g.slug
  )
)`;

/**
 * SQL for the IDs of the games that were seen on a stream (a row `s` of `streams`) before its end, the
 * one that it counts for first. A sale during the stream may be of any of them, and a text about it
 * goes by one of these before it goes by a title.
 */
export const gamesSeen = (sql: Sql) => sql`
  SELECT g.id FROM jsonb_array_elements(s.evidence->'seen') AS reason
  JOIN games g ON g.slug = reason->>'game'
  WHERE reason->>'by' = ANY (${[...SEEN_BY]}) AND (reason->>'at')::timestamptz <= s.ended_at
  ORDER BY g.id = s.game_id DESC, reason->>'at' DESC
`;
