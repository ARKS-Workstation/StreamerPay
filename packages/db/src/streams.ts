import type { StreamGame, StreamMatch, StreamSignal } from '@sp/domain';
import type postgres from 'postgres';

import { unlockInvites } from './invites';
import { playedOnStream, type PlayedGame } from './played-on-stream';
import { jsonbSafe } from './provider-events';

/**
 * Who is live on Twitch, and the streams of our games (plan 10.1, 10.6). `live_status` says of
 * every streamer whether they are live and since when, and nothing of what they stream; only a
 * stream of ours gets a row in `streams`.
 *
 * Twitch's messages may come late, twice or out of order, and what it lists as live runs a few
 * minutes behind them. So a status keeps the time it was true at (`updated_at`), by Twitch's clock,
 * and nothing older changes it. Whatever is written about a streamer is written with their
 * channels held, one message at a time, and never after `forgetTwitchChannel`.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

const MINUTE = 60_000;

/** For so long after a stream has ended, Twitch may go on listing it. */
const LISTED_AFTER_END_MINUTES = 5;

/** From when on Twitch's list can be believed about an end at `end`. */
export const listSettles = (end: Date): Date =>
  new Date(end.getTime() + LISTED_AFTER_END_MINUTES * MINUTE);

/** The recap comes this long after a stream (plan 9.10, P31). */
export const RECAP_DELAY_MINUTES = 60;

const RESTART_MINUTES = 10;

/** `stream.online` is sent within a minute or so; a later one is an old message sent again. */
const ONLINE_SENT_WITHIN_MINUTES = 3;

const latest = (...dates: Date[]): Date => new Date(Math.max(...dates.map(Number)));

/**
 * Whether a stream that started at `a` is an earlier one than a stream that started at `b`. Less
 * than a minute apart they are one stream: a message and Twitch's list may round its start
 * differently.
 */
export const isEarlierStream = (a: Date, b: Date): boolean => +a < +b - MINUTE;

/**
 * Whether an end so soon after a start may have been that of the stream before it, around a
 * restart: Twitch sends word of the two in either order. Its list decides, once it has caught up.
 */
export const mayBeRestart = (start: Date, end: Date): boolean =>
  +end < +start + RESTART_MINUTES * MINUTE;

/**
 * Whoever is on a stream that Twitch lists now still plays what they have played until this long
 * ago. The list is read every ten minutes, so no game is missed that was played for long enough.
 */
const STILL_PLAYING_MINUTES = 15;

/**
 * What a stream on this channel is compared with (`matchStream`); null when we do not watch it. With
 * the stream that is `on` since a moment, also which of our games its streamer is playing.
 */
export async function streamFacts(
  sql: Sql,
  twitchUserId: string,
  on: { since: Date; now: Date } | null = null,
): Promise<{ codes: string[]; games: StreamGame[]; played: string[] } | null> {
  const [owner] = await sql<{ creatorId: string; codes: string[] }[]>`
    SELECT c.id AS "creatorId",
           ARRAY(SELECT code FROM creator_codes WHERE creator_id = c.id ORDER BY code) AS codes
    FROM eventsub_subscriptions s JOIN creators c ON c.id = s.creator_id AND c.status <> 'closed'
    WHERE s.type = 'stream.online' AND s.twitch_user_id = ${twitchUserId} AND s.wanted
  `;
  if (!owner) return null;
  const games = await sql<StreamGame[]>`
    SELECT slug, twitch_category_id AS "twitchCategoryId", stream_names AS "streamNames"
    FROM games ORDER BY slug
  `;
  const { creatorId, codes } = owner;
  const played = on ? await playedOnStream(sql, { creatorId, from: on.since, to: on.now }) : [];
  const still = ({ until }: PlayedGame) =>
    on !== null && +until > +on.now - STILL_PLAYING_MINUTES * MINUTE;
  return { codes, games: [...games], played: played.filter(still).map(({ game }) => game) };
}

export interface LiveStatus {
  isLive: boolean;
  /** When the stream started, or when the last one ended. */
  since: Date;
  /** When this was true, by Twitch's clock. */
  asOf: Date;
}

export interface TwitchLiveStatus extends LiveStatus {
  /** Every channel of the streamer's that we watch: one person can have two. */
  twitchUserIds: string[];
}

export interface WatchedChannel {
  twitchUserId: string;
  creatorId: string;
  /** While its streamer counts as live: when that was true, by Twitch's clock. */
  liveAsOf: Date | null;
}

/** Every channel we watch. */
export async function watchedChannels(sql: Sql): Promise<WatchedChannel[]> {
  const rows = await sql<WatchedChannel[]>`
    SELECT s.twitch_user_id AS "twitchUserId", s.creator_id AS "creatorId",
           CASE WHEN l.is_live THEN l.updated_at END AS "liveAsOf"
    FROM eventsub_subscriptions s
    JOIN creators c ON c.id = s.creator_id AND c.status <> 'closed'
    LEFT JOIN live_status l ON l.creator_id = s.creator_id AND l.platform = 'twitch'
    WHERE s.type = 'stream.online' AND s.wanted
  `;
  return [...rows];
}

/** Nothing heard yet: not live, as of the beginning of time. */
const UNHEARD: LiveStatus = { isLive: false, since: new Date(0), asOf: new Date(0) };

async function readStatus(sql: Sql, creatorId: string): Promise<LiveStatus> {
  const [status] = await sql<LiveStatus[]>`
    SELECT is_live AS "isLive", since, updated_at AS "asOf" FROM live_status
    WHERE creator_id = ${creatorId} AND platform = 'twitch'
  `;
  return status ?? UNHEARD;
}

/** Writes the status, of which word came at `now`. Being live may unlock their invites (12.2). */
async function writeStatus(
  tx: postgres.TransactionSql,
  { creatorId, status, now }: { creatorId: string; status: LiveStatus; now: Date },
): Promise<void> {
  const { isLive, since, asOf } = status;
  await tx`
    INSERT INTO live_status (creator_id, platform, is_live, since, updated_at)
    VALUES (${creatorId}, 'twitch', ${isLive}, ${since}, ${asOf})
    ON CONFLICT (creator_id, platform) DO UPDATE
      SET is_live = EXCLUDED.is_live, since = EXCLUDED.since, updated_at = EXCLUDED.updated_at
  `;
  if (isLive) await unlockInvites(tx, { creatorId, now });
}

/** The status of the streamer whose channel this is; null when we do not watch it. */
export async function twitchLiveStatus(
  sql: Sql,
  twitchUserId: string,
): Promise<TwitchLiveStatus | null> {
  const channels = await sql<{ creatorId: string; twitchUserId: string }[]>`
    SELECT s.creator_id AS "creatorId", s.twitch_user_id AS "twitchUserId"
    FROM eventsub_subscriptions s
    JOIN eventsub_subscriptions own
      ON own.creator_id = s.creator_id AND own.type = s.type AND own.wanted
    WHERE s.type = 'stream.online' AND s.wanted AND own.twitch_user_id = ${twitchUserId}
    ORDER BY s.twitch_user_id
  `;
  const creatorId = channels[0]?.creatorId;
  if (!creatorId) return null;
  const status = await readStatus(sql, creatorId);
  return { ...status, twitchUserIds: channels.map((one) => one.twitchUserId) };
}

/**
 * Runs `body` with the channel's streamer held for the transaction: their messages are applied
 * one at a time, and none once the channel is no longer watched. Null when it is not. The streamer
 * comes before their channels, as in a sign-in, so that the two never wait for each other: whatever
 * is written about a streamer needs their row to stay (its foreign key).
 */
async function holding<T>(
  sql: postgres.Sql,
  twitchUserId: string,
  body: (tx: postgres.TransactionSql, creatorId: string, channels: number) => Promise<T>,
): Promise<T | null> {
  return sql.begin(async (tx) => {
    const held = await tx<{ creatorId: string; twitchUserId: string }[]>`
      SELECT s.creator_id AS "creatorId", s.twitch_user_id AS "twitchUserId"
      FROM eventsub_subscriptions s JOIN creators c ON c.id = s.creator_id AND c.status <> 'closed'
      WHERE s.type = 'stream.online' AND s.wanted AND s.creator_id = (
        SELECT creator_id FROM eventsub_subscriptions
        WHERE type = 'stream.online' AND twitch_user_id = ${twitchUserId}
      )
      ORDER BY s.id
      FOR KEY SHARE OF c FOR NO KEY UPDATE OF s
    `;
    const own = held.find((one) => one.twitchUserId === twitchUserId);
    return own ? body(tx, own.creatorId, held.length) : null;
  }) as Promise<T | null>;
}

/**
 * A stream began at `startedAt`, says a message sent at `sentAt`. Answers the status by then: not
 * live when an end after it is known already. Null when we do not watch the channel.
 */
export function streamStarted(
  sql: postgres.Sql,
  start: { twitchUserId: string; startedAt: Date; sentAt: Date },
): Promise<LiveStatus | null> {
  return holding(sql, start.twitchUserId, async (tx, creatorId) => {
    const { startedAt } = start;
    const promptly = startedAt.getTime() + ONLINE_SENT_WITHIN_MINUTES * MINUTE;
    const asOf = new Date(Math.min(start.sentAt.getTime(), promptly));
    const known = await readStatus(tx, creatorId);
    if (asOf <= known.asOf) return known;
    const since = known.isLive ? latest(known.since, startedAt) : startedAt;
    const status = { isLive: true, since, asOf };
    await writeStatus(tx, { creatorId, status, now: start.sentAt });
    return status;
  });
}

/** What says that a listed stream is ours, and its title, as they were at `at`. */
export interface SeenStream {
  title: string;
  match: StreamMatch;
  at: Date;
  /** How many were watching, from a look that is made at a steady pace; missing from any other. */
  viewers?: number | null;
}

/** Why a stream counts as ours, in `streams.evidence`: each reason once, with its first time. */
interface StreamEvidence {
  seen?: { by: StreamSignal; game: string | null; at: string }[];
}

function withReasons(evidence: StreamEvidence, { match, at }: SeenStream): StreamEvidence {
  const seen = (evidence.seen ?? []).map((one) => ({ ...one }));
  const time = at.toISOString();
  for (const { by, game } of match.reasons) {
    const known = seen.find((one) => one.by === by && one.game === game);
    if (!known) seen.push({ by, game, at: time });
    else if (time < known.at) known.at = time;
  }
  return { ...evidence, seen };
}

/**
 * Twitch lists this stream as live now. That makes its streamer live, if we did not know, unless
 * their stream has only just ended; and a stream of ours (`seen`) gets its row, or its row what is
 * new in it. `over` when the stream has ended, as far as we know; null when we do not watch the
 * channel.
 */
export function streamListed(
  sql: postgres.Sql,
  listed: {
    twitchUserId: string;
    stream: { id: string; startedAt: Date };
    seen: SeenStream | null;
    now: Date;
  },
): Promise<'live' | 'over' | null> {
  const { twitchUserId, stream, seen, now } = listed;
  const { startedAt } = stream;
  return holding(sql, twitchUserId, async (tx, creatorId, channels) => {
    const status = await readStatus(tx, creatorId);
    if (status.isLive) {
      // A newer stream is on, and Twitch still lists the one before it. (Of two channels, the
      // status does not say which.)
      if (channels === 1 && isEarlierStream(startedAt, status.since)) return 'over';
    } else if (startedAt <= status.asOf && now < listSettles(status.asOf)) {
      // The stream that ended is still listed, or one is that started just before the word of it.
      return 'over';
    }
    if (!status.isLive || isEarlierStream(status.since, startedAt)) {
      const live = { isLive: true, since: startedAt, asOf: latest(status.asOf, startedAt) };
      await writeStatus(tx, { creatorId, status: live, now });
    }
    await tx`
      UPDATE streams SET ended_at = NULL
      WHERE platform = 'twitch' AND platform_stream_id = ${stream.id} AND ended_at IS NOT NULL
    `;
    // A channel has one stream at a time, so the ones before this have ended, if nobody said so.
    await endStreams(tx, { twitchUserId, at: startedAt, before: startedAt, except: stream.id });
    if (seen) await recordStream(tx, { creatorId, twitchUserId, stream, seen });
    return 'live';
  });
}

/** Writes a stream of ours, or adds what is new to its row. */
async function recordStream(
  tx: postgres.TransactionSql,
  given: {
    creatorId: string;
    twitchUserId: string;
    stream: { id: string; startedAt: Date };
    seen: SeenStream;
  },
): Promise<void> {
  const { stream, seen } = given;
  const [row] = await tx<
    { game: string | null; title: string | null; evidence: StreamEvidence; asOf: Date }[]
  >`
    SELECT g.slug AS game, s.title, s.evidence, s.refreshed_at AS "asOf"
    FROM streams s LEFT JOIN games g ON g.id = s.game_id
    WHERE s.platform = 'twitch' AND s.platform_stream_id = ${stream.id}
    FOR UPDATE OF s
  `;
  const own = { game: seen.match.game, title: jsonbSafe(seen.title) as string, asOf: seen.at };
  const inCategory = seen.match.reasons.some(({ by }) => by === 'category');
  // An older message handled late adds its reason, and leaves what came after it. The code alone
  // names no game, so the one played before it stays. But where a game has a category, a title says
  // nothing of what is on now: many leave theirs as it was and go on to another game. The time then
  // stays the one at which the game was last seen (`showsItsGame`).
  const [newer, older] = !row || own.asOf >= row.asOf ? [own, row] : [row, own];
  const evidence = withReasons(row?.evidence ?? {}, seen);
  const viewers = seen.viewers ?? null;
  await tx`
    INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id, game_id,
                         title, started_at, evidence, refreshed_at, viewers_seen, viewer_looks)
    VALUES (${given.creatorId}, 'twitch', ${given.twitchUserId}, ${stream.id},
            (SELECT id FROM games WHERE slug = ${newer.game ?? older?.game ?? null}),
            ${newer.title}, ${stream.startedAt}, ${tx.json(evidence as postgres.JSONValue)},
            ${newer.asOf}, ${viewers ?? 0}, ${viewers === null ? 0 : 1})
    ON CONFLICT (platform, platform_stream_id) DO UPDATE
      SET game_id = EXCLUDED.game_id, title = EXCLUDED.title, evidence = EXCLUDED.evidence,
          refreshed_at = CASE WHEN ${inCategory} OR NOT EXISTS (
            SELECT FROM games g WHERE g.id = EXCLUDED.game_id AND g.twitch_category_id IS NOT NULL
          ) THEN EXCLUDED.refreshed_at ELSE streams.refreshed_at END,
          viewers_seen = streams.viewers_seen + EXCLUDED.viewers_seen,
          viewer_looks = streams.viewer_looks + EXCLUDED.viewer_looks
  `;
}

/**
 * Puts down that the streamer played our games on a stream that they are known to have had, though
 * nothing else says so: its row gets the reasons, and the game that was played longest.
 */
export async function recordPlayed(
  tx: postgres.TransactionSql,
  streamId: string,
  played: readonly PlayedGame[],
): Promise<void> {
  const [longest] = played;
  if (!longest) return;
  const reasons = played.map(({ game, since }) => ({
    ...{ by: 'played' as const, game },
    at: since.toISOString(),
  }));
  await tx`
    UPDATE streams
    SET game_id = (SELECT id FROM games WHERE slug = ${longest.game}),
        evidence = jsonb_set(evidence, '{seen}',
          coalesce(evidence->'seen', '[]') || ${tx.json(reasons)}::jsonb)
    WHERE id = ${streamId}
  `;
}

/**
 * A stream of which we only knew that it was on has ended at `endedAt`. If one of our games was
 * played on it for long enough, it was ours all along, and gets its row. That is for a game that was
 * played last of all, or while Twitch did not answer: any other is found while the stream is on.
 */
async function recordIfPlayed(
  tx: postgres.TransactionSql,
  given: {
    creatorId: string;
    twitchUserId: string;
    stream: { id: string; startedAt: Date };
    endedAt: Date;
  },
): Promise<void> {
  const { creatorId, twitchUserId, stream, endedAt } = given;
  const known = await tx`
    SELECT 1 FROM streams WHERE platform = 'twitch' AND platform_stream_id = ${stream.id}
  `;
  if (known.count > 0) return;
  const played = await playedOnStream(tx, { creatorId, from: stream.startedAt, to: endedAt });
  if (played.length === 0) return;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id, started_at,
                         evidence, refreshed_at)
    VALUES (${creatorId}, 'twitch', ${twitchUserId}, ${stream.id}, ${stream.startedAt}, '{}',
            ${endedAt})
    RETURNING id
  `;
  await recordPlayed(tx, row?.id ?? '', played);
}

/**
 * Ends the open streams that began before `before` on this channel, or on every channel of the
 * streamer `creatorId`, and the one with this ID whenever it began, and schedules what follows
 * each. What told us of the end first may have put it too late, so an earlier end stands. Answers
 * how many had been open.
 */
async function endStreams(
  tx: postgres.TransactionSql,
  which: {
    twitchUserId: string;
    creatorId?: string | null;
    at: Date;
    before: Date | null;
    streamId?: string | null;
    except?: string;
  },
): Promise<number> {
  const { twitchUserId, creatorId = null, at, before, streamId = null, except = null } = which;
  const ended = await tx<{ id: string; wasOpen: boolean }[]>`
    WITH ending AS (
      SELECT id, ended_at IS NULL AS was_open FROM streams
      WHERE platform = 'twitch'
        AND (platform_channel_id = ${twitchUserId} OR creator_id = ${creatorId})
        AND (ended_at IS NULL OR (platform_stream_id = ${streamId} AND ended_at > ${at}))
        AND (platform_stream_id = ${streamId} OR started_at < ${before})
        AND platform_stream_id IS DISTINCT FROM ${except}
      FOR UPDATE
    )
    UPDATE streams s SET ended_at = GREATEST(s.started_at, ${at})
    FROM ending WHERE s.id = ending.id
    RETURNING s.id, ending.was_open AS "wasOpen"
  `;
  if (ended.length === 0) return 0;
  const ids = ended.map(({ id }) => id);
  // A title or category set after the end was for the next stream. When nothing else made this
  // one ours, it never was, and nothing of it is kept (10.6).
  await tx`
    DELETE FROM streams s
    WHERE s.id = ANY (${ids}::uuid[]) AND s.evidence - 'seen' = '{}'
      AND jsonb_array_length(s.evidence->'seen') > 0 AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(s.evidence->'seen') AS reason
        WHERE (reason->>'at')::timestamptz <= s.ended_at
      )
  `;
  await tx`
    INSERT INTO stream_followups (stream_id, kind, due_at)
    SELECT s.id, f.kind, s.ended_at + f.minutes * interval '1 minute'
    FROM streams s CROSS JOIN (
      VALUES ('activation_check', 0), ('recap', ${RECAP_DELAY_MINUTES}::integer)
    ) AS f (kind, minutes)
    WHERE s.id = ANY (${ids}::uuid[])
    ON CONFLICT (stream_id, kind) DO UPDATE SET due_at = EXCLUDED.due_at
      WHERE stream_followups.done_at IS NULL
  `;
  return ended.filter(({ wasOpen }) => wasOpen).length;
}

export interface StreamEnd {
  twitchUserId: string;
  /** The stream that ended; null in a message of the kind Twitch sent before June 2026. */
  streamId: string | null;
  /** When Twitch sent the message. */
  at: Date;
  /** The status that `others` was found with. */
  known: LiveStatus;
  /** Other streams of the streamer's that are on all the same. */
  others: readonly { userId: string; startedAt: Date }[];
}

const same = (a: LiveStatus, b: LiveStatus): boolean =>
  a.isLive === b.isLive && +a.since === +b.since && +a.asOf === +b.asOf;

/**
 * The channel's stream has ended. Its row gets its end and its follow-ups, and the streamer is no
 * longer live, unless another stream of theirs is. If none is, any other stream of theirs that is
 * still open ended without our hearing of it, and ends here too. Null when we do not watch the
 * channel. `changed`, and nothing is written, when the status is not the known one any more: a
 * start was handled meanwhile, and the end may have to be looked at another way.
 */
export function streamEnded(
  sql: postgres.Sql,
  { twitchUserId, streamId, at, known, others }: StreamEnd,
): Promise<{ live: boolean; ended: number } | 'changed' | null> {
  return holding(sql, twitchUserId, async (tx, creatorId, channels) => {
    const status = await readStatus(tx, creatorId);
    if (!same(status, known)) return 'changed';
    const late = at <= status.asOf;
    // The status is about this very stream: of two channels, it does not say which. (An end that
    // came late, after the next start, leaves no ten minutes in between.)
    if (streamId && status.isLive && others.length === 0 && channels === 1) {
      const stream = { id: streamId, startedAt: status.since };
      await recordIfPlayed(tx, { creatorId, twitchUserId, stream, endedAt: at });
    }
    const live = late ? status.isLive : others.length > 0;
    let before: Date | null;
    if (late) {
      // They have gone live since, or their end is known. Without an ID, it was a stream that
      // began before the one that is live now.
      before = !live ? at : streamId ? null : new Date(Math.min(+at, +status.since));
    } else {
      const since = live ? latest(...others.map(({ startedAt }) => startedAt)) : at;
      await writeStatus(tx, { creatorId, status: { isLive: live, since, asOf: at }, now: at });
      before = others.find(({ userId }) => userId === twitchUserId)?.startedAt ?? at;
    }
    const all = late || live ? null : creatorId;
    const which = { twitchUserId, creatorId: all, streamId, at, before };
    return { live, ended: await endStreams(tx, which) };
  });
}

/** Twitch's list is read every ten minutes and runs five behind; the rest is for a slow one. */
const SEEN_WITHIN_MINUTES = 20;

/**
 * SQL that is true for an open stream (a row of `streams`, under that name) that still shows the
 * game of its row. Its streamer may have gone on to another game. We drop that unread (10.6), so
 * all there is to tell by is that Twitch has not listed the stream under this game for a while: in
 * its category, or by its title for a game that has none yet.
 */
export const showsItsGame = (sql: Sql) => sql`(
  streams.ended_at IS NULL
  AND streams.refreshed_at > now() - make_interval(mins => ${SEEN_WITHIN_MINUTES}::integer)
)`;

/**
 * The hand-off to what follows a stream of ours: the activation check (plan 10.3, 10.4) and the
 * recap (9.10, M4.6). The job that does one asks which streams are due, and takes each in a
 * transaction of its own (`takeFollowup`), so that one that fails is still due and holds up no
 * other.
 */
export type StreamFollowup = 'activation_check' | 'recap';

/**
 * The streams that are due for `kind` by now, the longest due first. A stream that turned out to
 * be live after all waits until it has really ended. One that is long past, from before the job
 * existed for instance, is given as well: its end tells the job whether it is still worth doing.
 */
export async function dueFollowups(
  sql: Sql,
  { kind, now, limit }: { kind: StreamFollowup; now: Date; limit: number },
): Promise<string[]> {
  const due = await sql<{ streamId: string }[]>`
    SELECT s.id AS "streamId"
    FROM stream_followups f JOIN streams s ON s.id = f.stream_id
    JOIN creators c ON c.id = s.creator_id AND c.status <> 'closed'
    WHERE f.kind = ${kind} AND f.done_at IS NULL AND f.due_at <= ${now} AND s.ended_at IS NOT NULL
    ORDER BY f.due_at, f.stream_id
    LIMIT ${limit}
  `;
  return due.map(({ streamId }) => streamId);
}

/** A stream of ours that has ended. */
export interface EndedStream {
  creatorId: string;
  startedAt: Date;
  endedAt: Date;
}

/**
 * Takes one of them: it is done if the transaction commits, and still due if it does not. The
 * stream and its streamer are held until then. Null when it is not due any more, and when somebody
 * else has either of them just now: then nothing waits for it, and it is still due at the next run.
 */
export async function takeFollowup(
  tx: postgres.TransactionSql,
  { streamId, kind, now }: { streamId: string; kind: StreamFollowup; now: Date },
): Promise<EndedStream | null> {
  const [stream] = await tx<EndedStream[]>`
    SELECT s.creator_id AS "creatorId", s.started_at AS "startedAt", s.ended_at AS "endedAt"
    FROM stream_followups f JOIN streams s ON s.id = f.stream_id
    JOIN creators c ON c.id = s.creator_id AND c.status <> 'closed'
    WHERE f.stream_id = ${streamId} AND f.kind = ${kind} AND f.done_at IS NULL
      AND f.due_at <= ${now} AND s.ended_at IS NOT NULL
    FOR NO KEY UPDATE OF c, s, f SKIP LOCKED
  `;
  if (!stream) return null;
  await tx`
    UPDATE stream_followups SET done_at = ${now} WHERE stream_id = ${streamId} AND kind = ${kind}
  `;
  return stream;
}

/** The one just taken is to be done again at `dueAt`. */
export async function putOffFollowup(
  tx: postgres.TransactionSql,
  { streamId, kind, dueAt }: { streamId: string; kind: StreamFollowup; dueAt: Date },
): Promise<void> {
  await tx`
    UPDATE stream_followups SET done_at = NULL, due_at = ${dueAt}
    WHERE stream_id = ${streamId} AND kind = ${kind}
  `;
}
