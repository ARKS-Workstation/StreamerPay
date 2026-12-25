import { listGameDetection, streamEnded, twitchLiveStatus, watchedChannels } from '@sp/db';
import type { HelixStream, TwitchHelix } from '@sp/integrations';
import type postgres from 'postgres';

import { defineJob } from './jobs';
import { asListed, LISTING_MINUTES, recordListed } from './streams';

/**
 * For the events that never reached us, a look at what Twitch lists every ten minutes (plan 10.1):
 *
 * - Every stream in our games' categories. One on a channel we watch is written down as if its
 *   event had come. All others are only counted: their IDs, names and titles stay in this process,
 *   out of the database, the queue and the log (10.6).
 * - The channels of everyone we have as live. What they stream may have become ours since, by its
 *   title too, which is all that tells while a game has no category. And they may have stopped: who
 *   is not listed in two looks in a row has, as of the first.
 */
export const POLL_MINUTES = 10;

const MINUTE = 60_000;

export interface StreamPollDeps {
  sql: postgres.Sql;
  helix: Pick<TwitchHelix, 'streamsByGame' | 'streamsByUser'>;
  clock?: () => Date;
}

export interface StreamPoll {
  /** How many of our games have a category on Twitch. */
  categories: number;
  /** Streams in them on channels we watch, and on all others. */
  ours: number;
  others: number;
  /** False when there were more streams than we read. */
  complete: boolean;
  /** Streamers we had as live who are not. */
  ended: number;
}

export function streamPoll({
  sql,
  helix,
  clock = () => new Date(),
}: StreamPollDeps): (signal?: AbortSignal) => Promise<StreamPoll> {
  /** Whom the last look missed: which status that was about, and when. Lost with the process. */
  let missed = new Map<string, { liveAsOf: Date; at: Date }>();

  /** Ends a streamer's streams as of `at`, unless they have been heard from since `liveAsOf`. */
  const end = async (twitchUserId: string, liveAsOf: Date, at: Date): Promise<boolean> => {
    const known = await twitchLiveStatus(sql, twitchUserId);
    if (!known?.isLive || +known.asOf !== +liveAsOf) return false;
    const stop = { twitchUserId, streamId: null, at, known, others: [] };
    const result = await streamEnded(sql, stop);
    return result !== null && result !== 'changed';
  };

  return async (signal) => {
    const games = await listGameDetection(sql);
    const categories = games.flatMap(({ twitchCategoryId }) => twitchCategoryId ?? []);
    const { streams, complete } = await helix.streamsByGame(categories, { signal });
    const channels = await watchedChannels(sql);
    const owners = new Map(channels.map((one) => [one.twitchUserId, one.creatorId]));
    const seen = new Set<string>();
    /** Writes down the streams on channels we watch, and says how many those are. */
    const record = async (listed: readonly HelixStream[]): Promise<number> => {
      let ours = 0;
      for (const stream of listed) {
        const creatorId = owners.get(stream.userId);
        if (!creatorId) continue;
        ours += 1;
        seen.add(creatorId);
        // One look every ten minutes, so that they add up to an average (P35).
        const about = { ...asListed(stream, clock()), viewers: stream.viewers };
        await recordListed(sql, stream, about, clock());
      }
      return ours;
    };
    const ours = await record(streams);

    // Twitch takes some minutes to list a stream, so one that has only just begun is not missing.
    const settled = clock().getTime() - POLL_MINUTES * MINUTE;
    const unseen = channels.flatMap(({ creatorId, twitchUserId, liveAsOf }) =>
      liveAsOf && liveAsOf.getTime() <= settled && !seen.has(creatorId)
        ? [{ creatorId, twitchUserId, liveAsOf }]
        : [],
    );
    const ids = unseen.map(({ twitchUserId }) => twitchUserId);
    await record(await helix.streamsByUser(ids, { signal }));

    const now = clock();
    const missing: typeof missed = new Map();
    let ended = 0;
    for (const { creatorId, twitchUserId, liveAsOf } of unseen) {
      if (seen.has(creatorId)) continue;
      const before = missed.get(creatorId);
      const first = before && +before.liveAsOf === +liveAsOf ? before : { liveAsOf, at: now };
      // The same look tried again, after it failed, is no second one.
      const second = +now >= +first.at + LISTING_MINUTES * MINUTE;
      if (!second) missing.set(creatorId, first);
      else if (await end(twitchUserId, liveAsOf, first.at)) ended += 1;
    }
    missed = missing;
    return { categories: categories.length, ours, others: streams.length - ours, complete, ended };
  };
}

export const streamPollJob = (deps: StreamPollDeps) => {
  const poll = streamPoll(deps);
  return defineJob<Record<string, never>>({
    name: 'twitch-category-poll',
    // Streams begin on the hour and the half hour, and Twitch lists them within five minutes.
    cron: '5-59/10 * * * *',
    retryLimit: 1,
    retryDelaySeconds: 60,
    expireInSeconds: 480,
    handler: async (_payload, context) => {
      context.log.info(await poll(context.signal), 'looked at the streams Twitch lists');
    },
  });
};
