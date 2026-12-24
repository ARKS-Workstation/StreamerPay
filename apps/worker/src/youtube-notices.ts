import {
  finishEvent,
  pendingEvent,
  pruneEvents,
  recordVideo,
  videoGone,
  videosOnRecord,
  YOUTUBE_NOTICE_JOB,
  YOUTUBE_NOTICE_POLICY,
} from '@sp/db';
import { nextQuotaDay } from '@sp/domain';
import {
  readStoredNotice,
  YouTubeApiError,
  type YouTubeApi,
  type YouTubeNotice,
} from '@sp/integrations';
import type postgres from 'postgres';

import { defineJob } from './jobs';

const MINUTE = 60_000;

/**
 * A new video may take YouTube's API a moment to know. One it does not give is looked up a second
 * time, after this long, before it counts as gone.
 */
export const SECOND_LOOK_MINUTES = 3;

export interface YouTubeNoticeDeps {
  sql: postgres.Sql;
  youTube: YouTubeApi;
  clock?: () => Date;
}

/** What became of the videos of a notice; none of them is named, for the log. */
export interface NoticeOutcome {
  ours: number;
  other: number;
  gone: number;
}

/** The notice is to be looked at again, in so many seconds. */
export interface NoticeWaits {
  again: number;
  why: string;
}

/**
 * Looks up the videos a notice names, in one `videos.list` call (plan 10.2), and puts down what
 * YouTube says of them now. So notices may come late, twice or in any order: each leaves what is
 * true when it is handled. A video that is not about our games leaves nothing (10.6). Null when
 * the channel is no longer watched.
 */
export async function handleNotice(
  deps: YouTubeNoticeDeps,
  { channelId, videos }: YouTubeNotice,
  receivedAt: Date,
  signal?: AbortSignal,
): Promise<NoticeOutcome | NoticeWaits | null> {
  const { sql, youTube } = deps;
  const at = (deps.clock ?? (() => new Date()))();
  const ids = videos.map(({ videoId }) => videoId);
  const known = await videosOnRecord(sql, { channelId, videoIds: ids });
  if (!known) return null;
  // That a video is gone which was not ours is nothing to us.
  const asked = videos.filter(({ videoId, gone }) => !gone || known.includes(videoId));
  const outcome: NoticeOutcome = { ours: 0, other: videos.length - asked.length, gone: 0 };
  if (asked.length === 0) return outcome;

  let found;
  try {
    found = await youTube.videos(
      asked.map(({ videoId }) => videoId),
      { signal },
    );
  } catch (error) {
    if (!(error instanceof YouTubeApiError) || !error.quotaUsedUp) throw error;
    const seconds = Math.ceil((nextQuotaDay(at).getTime() - at.getTime()) / 1000);
    return { again: seconds + 60, why: 'the day’s quota is used up' };
  }
  const shown = new Map(found.map((video) => [video.id, video]));
  const early = at.getTime() - receivedAt.getTime() < SECOND_LOOK_MINUTES * MINUTE;
  if (early && asked.some(({ videoId, gone }) => !gone && !shown.has(videoId))) {
    return { again: SECOND_LOOK_MINUTES * 60, why: 'YouTube does not show it yet' };
  }

  for (const { videoId } of asked) {
    const video = shown.get(videoId);
    // An unlisted video is one its streamer does not show to everyone, so neither do we.
    if (video?.isPublic) {
      const written = await recordVideo(sql, video, at);
      outcome[written === 'ours' ? 'ours' : 'other'] += 1;
    } else {
      await videoGone(sql, { channelId, videoId, at });
      outcome.gone += 1;
    }
  }
  return outcome;
}

/**
 * Handles a notice the api stored (plan 3.3), then marks it handled and empties it: of a video that
 * is not ours, not even its ID stays (10.6). When YouTube does not answer, the job is tried again.
 */
export const youTubeNoticeJob = (
  deps: YouTubeNoticeDeps & {
    /** Queues this job again, `seconds` from now. */
    again: (payload: { eventId: string }, requestId: string, seconds: number) => Promise<unknown>;
  },
) =>
  defineJob<{ eventId: string }>({
    name: YOUTUBE_NOTICE_JOB,
    ...YOUTUBE_NOTICE_POLICY,
    concurrency: 4,
    handler: async ({ eventId }, context) => {
      const stored = await pendingEvent(deps.sql, 'youtube', eventId);
      if (!stored) {
        context.log.info({ eventId }, 'no YouTube notice to handle');
        return;
      }
      const notice = readStoredNotice(stored.payload);
      const outcome = notice
        ? await handleNotice(deps, notice, stored.receivedAt, context.signal)
        : null;
      if (outcome && 'again' in outcome) {
        // By a new job rather than a retry: nothing has failed.
        await deps.again({ eventId }, context.requestId, outcome.again);
        context.log.info({ eventId, outcome: outcome.why }, 'a YouTube notice waits');
        return;
      }
      await finishEvent(deps.sql, 'youtube', eventId, (deps.clock ?? (() => new Date()))());
      context.log.info({ eventId, ...outcome }, 'handled a YouTube notice');
    },
  });

/** Deletes YouTube's notices that are three days old, at 33 minutes past each hour. */
export const youTubeNoticePruneJob = (sql: postgres.Sql, clock: () => Date = () => new Date()) =>
  defineJob<Record<string, never>>({
    name: 'youtube-notice-prune',
    cron: '33 * * * *',
    retryLimit: 2,
    retryDelaySeconds: 60,
    handler: async (_payload, context) => {
      const pruned = await pruneEvents(sql, 'youtube', clock());
      context.log.info(pruned, 'pruned old YouTube notices');
    },
  });
