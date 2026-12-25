import {
  isEarlierStream,
  listSettles,
  mayBeRestart,
  streamEnded,
  streamFacts,
  streamListed,
  streamStarted,
  twitchLiveStatus,
} from '@sp/db';
import { matchStream } from '@sp/domain';
import type { HelixStream, TwitchEvent, TwitchHelix } from '@sp/integrations';
import type postgres from 'postgres';

import type { TwitchEventOutcome } from './twitch-events';

/**
 * Who is live, and with what (plan 10.1, T43). EventSub says that a stream began or ended, or that
 * a channel's title or category changed; Get Streams, asked by the channel's ID, says which stream
 * is on and what it is about. A stream of one of our games is recorded, and of any other only that
 * its streamer is live (10.6): nothing about it is stored or logged.
 *
 * Get Streams lags behind the events by up to a few minutes in both directions, and the events may
 * come in any order: `@sp/db`'s `streams.ts` puts them in theirs.
 */

const MINUTE = 60_000;

/** How long Twitch may take to list a stream that has begun, with its title and category. */
export const LISTING_MINUTES = 5;

/** Until it does, we look again after this long (plan 10.1: 30 to 60 seconds). */
export const LOOK_AGAIN_SECONDS = 45;

/**
 * An update is looked at this long after it was sent. By then the `stream.offline` sent before it
 * has been handled, so a title set for the next stream is not taken for the last one's.
 */
export const UPDATE_SETTLES_SECONDS = 60;

export interface StreamDeps {
  sql: postgres.Sql;
  helix: Pick<TwitchHelix, 'streamsByUser'>;
}

type Of<Type extends TwitchEvent['type']> = Extract<TwitchEvent, { type: Type }>;

const secondsSince = (at: Date, now: Date): number => (now.getTime() - at.getTime()) / 1000;

const notListed = (at: Date, now: Date): TwitchEventOutcome =>
  secondsSince(at, now) < LISTING_MINUTES * 60
    ? { again: LOOK_AGAIN_SECONDS, why: 'Twitch does not list the stream yet' }
    : 'Twitch did not list the stream';

/** The wait until Twitch's list can be believed about an end at `end`; null when it can. */
const settling = (end: Date, now: Date): TwitchEventOutcome | null => {
  const seconds = Math.ceil(secondsSince(now, listSettles(end)));
  return seconds > 0 ? { again: seconds, why: 'waits for Twitch to list what is on by now' } : null;
};

/**
 * Writes down a stream that Twitch lists as live: that its streamer is, and the stream itself if
 * it was about one of our games at `at`, or they are playing one on their creator copy.
 */
export async function recordListed(
  sql: postgres.Sql,
  stream: HelixStream,
  about: { title: string; categoryId: string | null; at: Date; viewers?: number | null },
  now: Date,
): Promise<string> {
  const facts = await streamFacts(sql, stream.userId, { since: stream.startedAt, now });
  const match = facts && matchStream(about, facts);
  const status = await streamListed(sql, {
    twitchUserId: stream.userId,
    stream,
    seen: match && { title: about.title, match, at: about.at, viewers: about.viewers ?? null },
    now,
  });
  if (!status) return 'not watched';
  if (status === 'over') return 'over already';
  return match ? 'live with one of our games' : 'live';
}

/** What a listed stream is about; Twitch's list may be a few minutes old. */
export const asListed = ({ title, gameId, startedAt }: HelixStream, now: Date) => ({
  title,
  categoryId: gameId,
  at: new Date(Math.max(startedAt.getTime(), now.getTime() - LISTING_MINUTES * MINUTE)),
});

/**
 * `stream.online`: the streamer is live at once, and what with as soon as Twitch lists it. When an
 * end just after this start was handled first, it may have been that of the stream before it: then
 * Twitch's list says which.
 */
export async function handleOnline(
  { sql, helix }: StreamDeps,
  { userId, startedAt, at }: Of<'stream.online'>,
  now: Date,
): Promise<TwitchEventOutcome> {
  const status = await streamStarted(sql, { twitchUserId: userId, startedAt, sentAt: at });
  if (!status) return 'not watched';
  if (!status.isLive) {
    if (!mayBeRestart(startedAt, status.asOf)) return 'over already';
    const wait = settling(status.asOf, now);
    if (wait) return wait;
  }
  const [stream] = await helix.streamsByUser([userId]);
  // Not listed yet, or not with its title and category, or the stream before it still is.
  const empty = !stream || !(stream.gameId || stream.title);
  if (empty || isEarlierStream(stream.startedAt, startedAt)) {
    return status.isLive ? notListed(at, now) : 'over already';
  }
  return recordListed(sql, stream, asListed(stream, now), now);
}

/**
 * `channel.update`: the title or category changed to something of ours (the api has dropped every
 * other), mid-stream when the channel is live. The event says what it changed to, and Get Streams
 * only which stream it is: its own title and category may still be the old ones.
 */
export async function handleUpdate(
  { sql, helix }: StreamDeps,
  { userId, title, categoryId, at }: Of<'channel.update'>,
  now: Date,
): Promise<TwitchEventOutcome> {
  const settles = Math.ceil(UPDATE_SETTLES_SECONDS - secondsSince(at, now));
  if (settles > 0) return { again: settles, why: 'waits for what was sent before it' };
  const [stream] = await helix.streamsByUser([userId]);
  if (!stream) {
    const live = (await twitchLiveStatus(sql, userId))?.isLive;
    return live ? notListed(at, now) : 'not live';
  }
  // Set before this stream began: what the stream is about, its own `stream.online` looks up.
  if (at < stream.startedAt) return 'from before the stream';
  return recordListed(sql, stream, { title, categoryId, at }, now);
}

/**
 * `stream.offline`: the streamer is not live any more, and a stream of ours has ended. The message
 * alone does not settle that just after a start, when it may be about the stream before a restart,
 * nor for a streamer with two channels, who may be live on the other. Then they count as live until
 * Twitch's list has caught up, and it decides.
 */
export async function handleOffline(
  deps: StreamDeps,
  event: Of<'stream.offline'>,
  now: Date,
): Promise<TwitchEventOutcome> {
  const { sql, helix } = deps;
  const { userId, streamId, at } = event;
  const known = await twitchLiveStatus(sql, userId);
  if (!known) return 'not watched';
  const { isLive, since, asOf, twitchUserIds } = known;
  let others: HelixStream[] = [];
  if (isLive && at > asOf && (mayBeRestart(since, at) || twitchUserIds.length > 1)) {
    const wait = settling(at, now);
    if (wait) return wait;
    others = (await helix.streamsByUser(twitchUserIds)).filter(({ id }) => id !== streamId);
  }
  const result = await streamEnded(sql, { twitchUserId: userId, streamId, at, known, others });
  if (result === 'changed') return handleOffline(deps, event, now);
  if (!result) return 'not watched';
  return `${result.live ? 'still live' : 'offline'}, ended ${result.ended} of our streams`;
}
