import { CHAPTER_EVENTS_PER_LICENCE } from '@sp/config';
import type postgres from 'postgres';

import { believed } from './play';

/**
 * The chapters and checkpoints that a creator reaches in their copy (plan 8.2, T60): how far a
 * series has come (11.4). Only creator copies send them (Game Licence 9.3).
 */

/** A chapter or checkpoint, as the game reports it. */
export interface ChapterEvent {
  /** Made by the game; an event counts once. */
  eventId: string;
  type: 'chapter' | 'checkpoint';
  /** The game's own name for it. */
  chapterId: string;
  /** By the device's clock. */
  occurredAt: Date;
}

export type ChapterEventResult =
  | 'accepted'
  /** This licence has sent it before. */
  | 'duplicate'
  /** The ID is another licence's. */
  | 'id_conflict';

export type ChapterResult =
  | { status: 'kept'; events: ChapterEventResult[] }
  /** The licence has sent as many as it may in a day. None of these is kept: send them later. */
  | { status: 'too_many'; retryAfterSeconds: number };

/**
 * Keeps the events that are new, and says for each one, in the order sent, what became of it. The
 * licence is held meanwhile, so that two batches at once cannot both take the last places.
 */
export async function recordChapters(
  tx: postgres.TransactionSql,
  entitlementId: string,
  events: readonly ChapterEvent[],
  now: Date = new Date(),
): Promise<ChapterResult> {
  await tx`SELECT 1 FROM entitlements WHERE id = ${entitlementId} FOR NO KEY UPDATE`;
  const ids = events.map(({ eventId }) => eventId);
  const seen = await tx<{ event_id: string }[]>`
    SELECT event_id FROM game_events WHERE event_id = ANY(${ids}::uuid[])
  `;
  const had = new Set(seen.map((row) => row.event_id));
  const retryAfterSeconds = await secondsToWait(
    tx,
    entitlementId,
    new Set(ids.filter((id) => !had.has(id))).size,
    now,
  );
  if (retryAfterSeconds > 0) return { status: 'too_many', retryAfterSeconds };

  // By ID, so that two batches with the same events wait for each other and never both ways round.
  const added = await tx<{ event_id: string }[]>`
    INSERT INTO game_events (event_id, entitlement_id, type, chapter_id, occurred_at, received_at)
    SELECT event_id, ${entitlementId}, type, chapter_id, occurred_at, ${now}::timestamptz
    FROM unnest(${events.map(({ eventId }) => eventId)}::uuid[],
                ${events.map(({ type }) => type)}::text[],
                ${events.map(({ chapterId }) => chapterId)}::text[],
                ${events.map(({ occurredAt }) => believed(occurredAt, now).toISOString())}::timestamptz[])
         WITH ORDINALITY AS sent (event_id, type, chapter_id, occurred_at, place)
    ORDER BY event_id, place
    ON CONFLICT (event_id) DO NOTHING
    RETURNING event_id
  `;
  const fresh = new Set(added.map((row) => row.event_id));
  const rest = events.map(({ eventId }) => eventId).filter((id) => !fresh.has(id));
  const ours = await tx<{ event_id: string }[]>`
    SELECT event_id FROM game_events
    WHERE event_id = ANY(${rest}::uuid[]) AND entitlement_id = ${entitlementId}
  `;
  const known = new Set(ours.map((row) => row.event_id));
  return {
    status: 'kept',
    events: events.map(({ eventId }) => {
      if (fresh.delete(eventId)) {
        known.add(eventId);
        return 'accepted';
      }
      return known.has(eventId) ? 'duplicate' : 'id_conflict';
    }),
  };
}

/** Until the licence may add so many more events: 0 when it may now. */
async function secondsToWait(
  tx: postgres.TransactionSql,
  entitlementId: string,
  more: number,
  now: Date,
): Promise<number> {
  const { limit, windowSeconds } = CHAPTER_EVENTS_PER_LICENCE;
  if (more === 0) return 0;
  // The one that has to leave the window first, so that all of them fit. By when they came, and not
  // by when they happened: the device says that.
  const [last] = await tx<{ received_at: Date }[]>`
    SELECT received_at FROM game_events WHERE entitlement_id = ${entitlementId}
    ORDER BY received_at DESC OFFSET ${limit - more} LIMIT 1
  `;
  if (!last) return 0;
  return Math.max(
    0,
    Math.ceil((last.received_at.getTime() - now.getTime()) / 1000) + windowSeconds,
  );
}

/** One chapter or checkpoint that a licence's player has reached, once or more often. */
export interface ReachedChapter {
  type: ChapterEvent['type'];
  chapterId: string;
  firstReachedAt: Date;
  lastReachedAt: Date;
}

/** How far the player of a creator licence has come: what they reached, in that order. */
export async function seriesProgress(
  sql: postgres.Sql | postgres.TransactionSql,
  entitlementId: string,
): Promise<ReachedChapter[]> {
  const reached = await sql<ReachedChapter[]>`
    SELECT type, chapter_id AS "chapterId",
           min(occurred_at) AS "firstReachedAt", max(occurred_at) AS "lastReachedAt"
    FROM game_events WHERE entitlement_id = ${entitlementId}
    GROUP BY type, chapter_id
    ORDER BY min(occurred_at), type, chapter_id
  `;
  return [...reached];
}
