import { PLAY_EVIDENCE } from '@sp/config';
import type postgres from 'postgres';

import { minutesIn } from './play';

/**
 * What playing a creator copy shows of a streamer's channel (plan 10.2, 10.3, P18; Privacy Policy
 * 14.9): the game itself says when it was played, whatever the title or the category of a stream is.
 * Only their creator copy counts. A game that they bought, or were given another copy of, may be
 * played for no viewer.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

const MINUTE = 60_000;
const DAY = 86_400_000;

/** The minutes from one moment to another, those that they fall in included. */
const minutesFrom = (sql: Sql, from: Date, to: Date): postgres.Fragment => sql`
  int4range(${Math.floor(from.getTime() / MINUTE)}, ${Math.ceil(to.getTime() / MINUTE)})
`;

/** The minutes that a creator `c` played of a game `g` on their creator copy, within `range`. */
const playedMinutes = (sql: Sql, range: postgres.Fragment): postgres.Fragment => sql`
  SELECT range_agg(p.covered) * int4multirange(${range}) AS minutes
  FROM entitlements e JOIN play_sessions p ON p.entitlement_id = e.id
  WHERE e.user_id = c.user_id AND e.game_id = g.id AND e.kind = 'creator' AND p.covered && ${range}
`;

/** A game that a streamer played for long enough while a stream was on. */
export interface PlayedGame {
  /** Its slug. */
  game: string;
  /** When it had been played for long enough to say so. */
  since: Date;
  /** When the last minute of it was over. */
  until: Date;
}

/** The games that a streamer played while a stream of theirs was on, the longest first. */
export async function playedOnStream(
  sql: Sql,
  { creatorId, from, to }: { creatorId: string; from: Date; to: Date },
): Promise<PlayedGame[]> {
  if (from >= to) return [];
  const rows = await sql<PlayedGame[]>`
    SELECT g.slug AS game, least(${to}::timestamptz, to_timestamp((
        SELECT minute + 1 FROM unnest(played.minutes) AS run,
          LATERAL generate_series(lower(run), upper(run) - 1) AS minute
        ORDER BY minute OFFSET ${PLAY_EVIDENCE.streamMinutes - 1} LIMIT 1
      ) * 60.0)) AS since,
      to_timestamp(upper(played.minutes) * 60.0) AS until
    FROM creators c CROSS JOIN games g
    CROSS JOIN LATERAL (${playedMinutes(sql, minutesFrom(sql, from, to))}) AS played
    WHERE c.id = ${creatorId}
      AND ${minutesIn(sql, sql`played.minutes`)} >= ${PLAY_EVIDENCE.streamMinutes}
    ORDER BY ${minutesIn(sql, sql`played.minutes`)} DESC, g.slug
  `;
  return [...rows];
}

/** Whoever has not played for so long begins anew. */
const BREAK_MINUTES = 15;

/**
 * The games that a streamer played in the days before a video of theirs was made at `at`. With `since`,
 * only those that they have begun to play after that. A game may tell of it long after, when it was
 * played without a connection, so that goes by its minutes alone.
 */
export async function playedBefore(
  sql: Sql,
  { creatorId, at, since = null }: { creatorId: string; at: Date; since?: Date | null },
): Promise<string[]> {
  const from = new Date(at.getTime() - PLAY_EVIDENCE.videoDays * DAY);
  const minute = since && Math.floor(since.getTime() / MINUTE);
  const begun = minute
    ? sql`played.minutes && int4range(${minute}, NULL)
        AND NOT played.minutes && int4range(${minute - BREAK_MINUTES}, ${minute})`
    : sql`true`;
  const rows = await sql<{ game: string }[]>`
    SELECT g.slug AS game FROM creators c CROSS JOIN games g
    CROSS JOIN LATERAL (${playedMinutes(sql, minutesFrom(sql, from, at))}) AS played
    WHERE c.id = ${creatorId} AND ${minutesIn(sql, sql`played.minutes`)} > 0 AND ${begun}
    ORDER BY g.slug
  `;
  return rows.map(({ game }) => game);
}
