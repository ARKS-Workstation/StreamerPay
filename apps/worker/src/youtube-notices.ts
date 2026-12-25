import {
  finishEvent,
  otherPendingEvents,
  pendingEvent,
  pruneEvents,
  recordVideo,
  videoGone,
  videosOnRecord,
  YOUTUBE_NOTICE_JOB,
  YOUTUBE_NOTICE_POLICY,
} from '@sp/db';
import {
  readStoredNotice,
  YouTubeApiError,
  type YouTubeApi,
  type YouTubeNotice,
  type YouTubeVideo,
} from '@sp/integrations';
import type postgres from 'postgres';

import { defineJob } from './jobs';

const MINUTE = 60_000;

/**
 * A new video may take YouTube's API a moment to know. One it does not give is looked up a second
 * time, after this long, before it counts as gone.
 */
export const SECOND_LOOK_MINUTES = 3;

/** While no quota is left, a notice asks again this often: a new day's begins at some hour. */
const QUOTA_WAIT_MINUTES = 60;

/** The videos that one call gives, for one unit of the quota. */
const A_CALL = 50;

export interface YouTubeNoticeDeps {
  sql: postgres.Sql;
  youTube: Pick<YouTubeApi, 'videos'>;
  clock?: () => Date;
}

/** A notice that waits, and since when. */
export interface WaitingNotice {
  notice: YouTubeNotice;
  receivedAt: Date;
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

/** What became of a notice: null when its channel is no longer watched. */
type Handled = NoticeOutcome | NoticeWaits | { failed: unknown } | null;

/**
 * Looks up the videos these notices name, in one `videos.list` call (plan 10.2), and puts down what
 * YouTube says of them now. So notices may come late, twice or in any order: each leaves what is
 * true when it is handled. A video that is not about our games leaves nothing (10.6), but that its
 * streamer is live, while it is.
 *
 * Gives what became of each, in their order. There are fewer when one call cannot ask about all of
 * their videos: the first one is always among them, and the rest are for the next call.
 */
export async function handleNotices(
  deps: YouTubeNoticeDeps,
  waiting: readonly WaitingNotice[],
  signal?: AbortSignal,
): Promise<Handled[]> {
  const { sql, youTube } = deps;
  const at = (deps.clock ?? (() => new Date()))();
  const ids = new Set<string>();
  const looks: {
    notice: YouTubeNotice;
    receivedAt: Date;
    asked: YouTubeNotice['videos'] | null;
  }[] = [];
  for (const { notice, receivedAt } of waiting) {
    const { channelId, videos } = notice;
    const videoIds = videos.map(({ videoId }) => videoId);
    const known = await videosOnRecord(sql, { channelId, videoIds });
    // That a video is gone which was not ours is nothing to us.
    const asked = known && videos.filter(({ videoId, gone }) => !gone || known.includes(videoId));
    const all = new Set([...ids, ...(asked ?? []).map(({ videoId }) => videoId)]);
    if (looks.length > 0 && all.size > A_CALL) break;
    for (const id of all) ids.add(id);
    looks.push({ notice, receivedAt, asked });
  }

  let found: YouTubeVideo[] = [];
  let usedUp = false;
  try {
    if (ids.size > 0) found = await youTube.videos([...ids], { signal });
  } catch (error) {
    if (!(error instanceof YouTubeApiError) || !error.quotaUsedUp) throw error;
    usedUp = true;
  }
  const shown = new Map(found.map((video) => [video.id, video]));
  /** What became of a video. Several notices may be about one. */
  const became = new Map<string, keyof NoticeOutcome>();
  const look = async (channelId: string, videoId: string): Promise<keyof NoticeOutcome> => {
    const video = shown.get(videoId);
    if (video) {
      return (await recordVideo(sql, video, at, { edited: true })) === 'ours' ? 'ours' : 'other';
    }
    await videoGone(sql, { channelId, videoId, at });
    return 'gone';
  };

  const handled: Handled[] = [];
  for (const { notice, receivedAt, asked } of looks) {
    const { channelId, videos } = notice;
    if (!asked) {
      handled.push(null);
      continue;
    }
    if (usedUp && asked.length > 0) {
      handled.push({ again: QUOTA_WAIT_MINUTES * 60, why: 'the day’s quota is used up' });
      continue;
    }
    const early = at.getTime() - receivedAt.getTime() < SECOND_LOOK_MINUTES * MINUTE;
    if (early && asked.some(({ videoId, gone }) => !gone && !shown.has(videoId))) {
      handled.push({ again: SECOND_LOOK_MINUTES * 60, why: 'YouTube does not show it yet' });
      continue;
    }
    const outcome: NoticeOutcome = { ours: 0, other: videos.length - asked.length, gone: 0 };
    try {
      for (const { videoId } of asked) {
        const what = became.get(videoId) ?? (await look(channelId, videoId));
        became.set(videoId, what);
        outcome[what] += 1;
      }
      handled.push(outcome);
    } catch (error) {
      handled.push({ failed: error });
    }
  }
  return handled;
}

/** Handles one notice, as `handleNotices` does. */
export async function handleNotice(
  deps: YouTubeNoticeDeps,
  notice: YouTubeNotice,
  receivedAt: Date,
  signal?: AbortSignal,
): Promise<NoticeOutcome | NoticeWaits | null> {
  const [handled = null] = await handleNotices(deps, [{ notice, receivedAt }], signal);
  if (handled && 'failed' in handled) throw handled.failed;
  return handled;
}

/**
 * Handles a notice the api stored (plan 3.3), then marks it handled and empties it: of a video that
 * is not ours, not even its ID stays (10.6). When YouTube does not answer, the job is tried again.
 *
 * Whatever else waits goes along, as far as one call reaches. When somebody edits all of their
 * videos at once, YouTube sends a notice for each, and one call for each of those would use up the
 * day's quota for everybody.
 */
export const youTubeNoticeJob = (
  deps: YouTubeNoticeDeps & {
    /** Queues this job again, `seconds` from now. */
    again: (payload: { eventId: string }, requestId: string, seconds: number) => Promise<unknown>;
  },
) => {
  /**
   * What was asked about without an end: the notice's own job sees to it, and nobody else asks
   * again, or one video that YouTube does not show yet would cost a call in every job that follows.
   */
  const left = new Set<string>();
  return defineJob<{ eventId: string }>({
    name: YOUTUBE_NOTICE_JOB,
    ...YOUTUBE_NOTICE_POLICY,
    // One after another: two at once would take the same notices along.
    concurrency: 1,
    handler: async ({ eventId }, context) => {
      const { sql } = deps;
      left.delete(eventId);
      const own = await pendingEvent(sql, 'youtube', eventId);
      const events = [
        ...(own ? [{ eventId, ...own }] : []),
        ...(await otherPendingEvents(sql, 'youtube', {
          besides: [eventId, ...left],
          limit: A_CALL,
        })),
      ];
      if (events.length === 0) {
        context.log.info({ eventId }, 'no YouTube notice to handle');
        return;
      }
      const finish = (id: string) =>
        finishEvent(sql, 'youtube', id, (deps.clock ?? (() => new Date()))());
      const waiting: (WaitingNotice & { id: string })[] = [];
      for (const { eventId: id, payload, receivedAt } of events) {
        const notice = readStoredNotice(payload);
        if (notice) waiting.push({ id, notice, receivedAt });
        else await finish(id);
      }

      const handled = await handleNotices(deps, waiting, context.signal).catch((error: unknown) => {
        for (const { id } of waiting) left.add(id);
        throw error;
      });
      const outcome = { notices: 0, ours: 0, other: 0, gone: 0 };
      let broken: { failed: unknown } | null = null;
      for (const [n, what] of handled.entries()) {
        const id = waiting[n]?.id ?? '';
        if (what && 'failed' in what) {
          left.add(id);
          if (id === eventId) broken = what;
          else context.log.error({ err: what.failed, eventId: id }, 'a YouTube notice failed');
        } else if (what && 'again' in what) {
          left.add(id);
          if (id !== eventId) continue;
          // By a new job rather than a retry: nothing has failed.
          await deps.again({ eventId }, context.requestId, what.again);
          context.log.info({ eventId, outcome: what.why }, 'a YouTube notice waits');
        } else {
          await finish(id);
          outcome.notices += 1;
          for (const key of ['ours', 'other', 'gone'] as const) outcome[key] += what?.[key] ?? 0;
        }
      }
      if (outcome.notices > 0) context.log.info({ eventId, ...outcome }, 'handled YouTube notices');
      if (broken) throw broken.failed;
    },
  });
};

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
