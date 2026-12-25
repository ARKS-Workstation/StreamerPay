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
import {
  readStoredNotice,
  YouTubeApiError,
  type YouTubeApi,
  type YouTubeNotice,
  type YouTubeVideo,
} from '@sp/integrations';
import type postgres from 'postgres';

import { defineBatchJob, defineJob, type BatchedJob } from './jobs';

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

/**
 * How often the notices that came in are handled, together. Whoever edits all of their videos at once
 * has YouTube send one for each, and a call for each would use up the day's quota for everybody. Like
 * this they cost a unit for every fifty, and even if they trickle in all day, less than a third of it.
 */
const EVERY_SECONDS = 30;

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

/** A notice, and which of its videos YouTube is asked about: null when its channel is not watched. */
interface Look extends WaitingNotice {
  asked: YouTubeNotice['videos'] | null;
}

/** What YouTube says of these videos, fifty in a call, as far as it answers. */
async function lookUp(
  { youTube }: YouTubeNoticeDeps,
  ids: readonly string[],
  signal?: AbortSignal,
): Promise<{ shown: Map<string, YouTubeVideo>; open: Set<string>; refusal: unknown }> {
  const shown = new Map<string, YouTubeVideo>();
  const open = new Set(ids);
  for (let from = 0; from < ids.length; from += A_CALL) {
    const call = ids.slice(from, from + A_CALL);
    try {
      for (const video of await youTube.videos(call, { signal })) shown.set(video.id, video);
    } catch (refusal) {
      // The next call would hardly fare better.
      return { shown, open, refusal };
    }
    for (const id of call) open.delete(id);
  }
  return { shown, open, refusal: null };
}

/**
 * Looks up the videos that these notices name, together (plan 10.2), and puts down what YouTube says
 * of them now. So notices may come late, twice or in any order: each leaves what is true when it is
 * handled. A video that is not about our games leaves nothing (10.6), but that its streamer is live,
 * while it is. Gives what became of each notice, in their order.
 */
export async function handleNotices(
  deps: YouTubeNoticeDeps,
  waiting: readonly WaitingNotice[],
  signal?: AbortSignal,
): Promise<Handled[]> {
  const { sql } = deps;
  const at = (deps.clock ?? (() => new Date()))();
  const looks: Look[] = [];
  for (const { notice, receivedAt } of waiting) {
    const { channelId, videos } = notice;
    const videoIds = videos.map(({ videoId }) => videoId);
    const known = await videosOnRecord(sql, { channelId, videoIds });
    // That a video is gone which was not ours is nothing to us.
    const asked = known && videos.filter(({ videoId, gone }) => !gone || known.includes(videoId));
    looks.push({ notice, receivedAt, asked });
  }
  const ids = new Set(looks.flatMap(({ asked }) => (asked ?? []).map(({ videoId }) => videoId)));
  const { shown, open, refusal } = await lookUp(deps, [...ids], signal);

  /** What became of a video. Several notices may be about one. */
  const became = new Map<string, keyof NoticeOutcome>();
  const putDown = async (channelId: string, videoId: string): Promise<keyof NoticeOutcome> => {
    const video = shown.get(videoId);
    if (video) {
      return (await recordVideo(sql, video, at, { edited: true })) === 'ours' ? 'ours' : 'other';
    }
    await videoGone(sql, { channelId, videoId, at });
    return 'gone';
  };
  const handle = async ({ notice, receivedAt, asked }: Look): Promise<Handled> => {
    const { channelId, videos } = notice;
    if (!asked) return null;
    if (asked.some(({ videoId }) => open.has(videoId))) {
      if (!(refusal instanceof YouTubeApiError) || !refusal.quotaUsedUp) return { failed: refusal };
      return { again: QUOTA_WAIT_MINUTES * 60, why: 'the day’s quota is used up' };
    }
    const early = at.getTime() - receivedAt.getTime() < SECOND_LOOK_MINUTES * MINUTE;
    if (early && asked.some(({ videoId, gone }) => !gone && !shown.has(videoId))) {
      return { again: SECOND_LOOK_MINUTES * 60, why: 'YouTube does not show it yet' };
    }
    const outcome: NoticeOutcome = { ours: 0, other: videos.length - asked.length, gone: 0 };
    for (const { videoId } of asked) {
      const what = became.get(videoId) ?? (await putDown(channelId, videoId));
      became.set(videoId, what);
      outcome[what] += 1;
    }
    return outcome;
  };

  const handled: Handled[] = [];
  for (const look of looks) {
    // One that cannot be put down stops no other.
    handled.push(await handle(look).catch((failed: unknown) => ({ failed })));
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
 * Handles the notices the api stored (plan 3.3), then marks each handled and empties it: of a video
 * that is not ours, not even its ID stays (10.6). One that YouTube does not answer about is tried
 * again.
 */
export const youTubeNoticeJob = (
  deps: YouTubeNoticeDeps & {
    /** Queues this job again, `seconds` from now. */
    again: (payload: { eventId: string }, requestId: string, seconds: number) => Promise<unknown>;
  },
) =>
  defineBatchJob<{ eventId: string }>({
    name: YOUTUBE_NOTICE_JOB,
    ...YOUTUBE_NOTICE_POLICY,
    ...{ size: A_CALL, everySeconds: EVERY_SECONDS },
    handler: async (jobs) => {
      const { sql } = deps;
      const finish = (eventId: string) =>
        finishEvent(sql, 'youtube', eventId, (deps.clock ?? (() => new Date()))());
      const failures: unknown[] = jobs.map(() => null);
      const waiting: (WaitingNotice & { job: number })[] = [];
      for (const [job, { payload, context }] of jobs.entries()) {
        const { eventId } = payload;
        const stored = await pendingEvent(sql, 'youtube', eventId);
        const notice = stored && readStoredNotice(stored.payload);
        if (notice) waiting.push({ job, notice, receivedAt: stored.receivedAt });
        else {
          if (stored) await finish(eventId);
          context.log.info({ eventId }, 'no YouTube notice to handle');
        }
      }

      const handled = await handleNotices(deps, waiting, jobs[0]?.context.signal);
      for (const [n, { job }] of waiting.entries()) {
        const { payload, context } = jobs[job] as BatchedJob<{ eventId: string }>;
        const { eventId } = payload;
        const what = handled[n] ?? null;
        if (what && 'failed' in what) failures[job] = what.failed;
        else if (what && 'again' in what) {
          // By a new job rather than a retry: nothing has failed.
          await deps.again({ eventId }, context.requestId, what.again);
          context.log.info({ eventId, outcome: what.why }, 'a YouTube notice waits');
        } else {
          await finish(eventId);
          context.log.info({ eventId, ...what }, 'handled a YouTube notice');
        }
      }
      return failures;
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
