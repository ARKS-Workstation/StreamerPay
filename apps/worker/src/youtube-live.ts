import { broadcastMissed, dueBroadcasts, recordVideo, videoGone, type DueBroadcast } from '@sp/db';
import { broadcastState } from '@sp/domain';
import { YouTubeApiError, type YouTubeApi } from '@sp/integrations';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/**
 * Looks again at the streams and premieres on YouTube until they are over (plan 10.2): every five
 * minutes while one is on or about to be, every hour while its time is far off (`nextBroadcastCheck`
 * in @sp/domain). Fifty of them cost one unit of the quota.
 */

const MINUTE = 60_000;

/** One due within this many seconds is looked at now, since the next run is a minute away. */
const SLACK_SECONDS = 30;

/** Videos looked at in one run, and at once. */
const BATCH = 500;
const LOT = 50;

/** Looks this late fail the run, which the founders hear of (plan 3.8). */
const LATE_MINUTES = 15;

export interface YouTubeLiveDeps {
  sql: postgres.Sql;
  youTube: Pick<YouTubeApi, 'videos'>;
  clock?: () => Date;
}

/** What became of the videos looked at; none of them is named, for the log. */
export interface LiveCheck {
  live: number;
  upcoming: number;
  /** Ended, or gone. */
  over: number;
  /** Not shown, for the first time. */
  missing: number;
}

/** Puts down what YouTube says now of the videos that are due. */
export async function checkBroadcasts(
  { sql, youTube, clock = () => new Date() }: YouTubeLiveDeps,
  due: readonly DueBroadcast[],
  signal?: AbortSignal,
): Promise<LiveCheck> {
  const result: LiveCheck = { live: 0, upcoming: 0, over: 0, missing: 0 };
  for (let from = 0; from < due.length; from += LOT) {
    const lot = due.slice(from, from + LOT);
    const at = clock();
    const ids = lot.map(({ videoId }) => videoId);
    const shown = new Map((await youTube.videos(ids, { signal })).map((one) => [one.id, one]));
    for (const { videoId, channelId } of lot) {
      const video = shown.get(videoId);
      if (video) {
        await recordVideo(sql, video, at);
        result[broadcastState(video, at) ?? 'over'] += 1;
      } else if (await broadcastMissed(sql, { videoId, at })) {
        result.missing += 1;
      } else {
        await videoGone(sql, { channelId, videoId, at });
        result.over += 1;
      }
    }
  }
  return result;
}

export const youTubeLiveJob = (deps: YouTubeLiveDeps) =>
  defineJob<Record<string, never>>({
    name: 'youtube-live-check',
    cron: '* * * * *',
    retryLimit: 0,
    retryDelaySeconds: 1,
    expireInSeconds: 120,
    handler: async (_payload, { log, signal }) => {
      const now = (deps.clock ?? (() => new Date()))();
      const soon = new Date(now.getTime() + SLACK_SECONDS * 1000);
      const due = await dueBroadcasts(deps.sql, { now: soon, limit: BATCH });
      const [first] = due;
      if (!first) return;
      try {
        log.info(await checkBroadcasts(deps, due, signal), 'looked at the streams on YouTube');
      } catch (error) {
        if (!(error instanceof YouTubeApiError)) throw error;
        // The next run is a minute away. About the quota there is an alert of its own.
        const late = now.getTime() - first.dueAt.getTime() > LATE_MINUTES * MINUTE;
        if (late && !error.quotaUsedUp) throw error;
        log.warn({ err: error }, 'YouTube did not say which streams are on');
      }
    },
  });
