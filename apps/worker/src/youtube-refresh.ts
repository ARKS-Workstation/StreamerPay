import { YOUTUBE_REFRESH_DAYS } from '@sp/config';
import {
  agedChannels,
  agedVideos,
  recordFollowers,
  recordVideo,
  refreshChannel,
  videoGone,
  type Alerter,
} from '@sp/db';
import { channelAvatarUrl } from '@sp/domain';
import { YouTubeApiError, type YouTubeApi } from '@sp/integrations';
import type postgres from 'postgres';

import { defineJob } from './jobs';
import { inLanes } from './lanes';
import { quotaUsedUp } from './youtube-uploads';

/**
 * Asks YouTube again about the channels and videos it last told us of 20 days ago (plan 10.2). It
 * wants what we store refreshed or deleted within 30 days: this is the refreshing, and the
 * `retention` job does the deleting. Fifty of either cost one unit of the quota.
 */

const DAY = 86_400_000;

/** Channels or videos asked about at once. */
const LOT = 50;

/** Once YouTube has not answered about something this old, the founders hear of it. */
const LATE_DAYS = 25;

/** The incident: what we store of YouTube is about to be deleted, for want of an answer. */
export const YOUTUBE_REFRESH_ALERT = 'youtube_refresh';

export interface YouTubeRefreshDeps {
  sql: postgres.Sql;
  youTube: Pick<YouTubeApi, 'channels' | 'videos'>;
  alerter: Pick<Alerter, 'raise' | 'clear'>;
  clock?: () => Date;
  /** Nothing new is asked after this long. What is left is the next run's. */
  budgetMs?: number;
}

export interface YouTubeRefresh {
  channels: number;
  /**
   * They stay until their time is over, and are asked about at each run: a channel that was taken
   * down by mistake is often back within days, and its streamer would have to prove it again.
   */
  channelsNotShown: number;
  videos: number;
  /** Deleted by their owner, or private. Their rows are gone. */
  videosGone: number;
  /** What YouTube did not answer about, and how much of that is over 25 days old. */
  unanswered: number;
  late: number;
  lastError: string | null;
}

/** Refreshes what is due. What YouTube does not answer about is due again at the next run. */
export async function refreshYouTube(
  deps: Omit<YouTubeRefreshDeps, 'alerter'>,
  signal?: AbortSignal,
): Promise<YouTubeRefresh> {
  const { sql, youTube, clock = () => new Date(), budgetMs = 5 * 60_000 } = deps;
  const now = clock().getTime();
  const deadline = performance.now() + budgetMs;
  const due = new Date(now - YOUTUBE_REFRESH_DAYS * DAY);
  const result: YouTubeRefresh = {
    ...{ channels: 0, channelsNotShown: 0, videos: 0, videosGone: 0 },
    ...{ unanswered: 0, late: 0, lastError: null },
  };
  let broken: unknown;
  const inLots = async <Row extends { toldAt: Date }>(
    rows: readonly Row[],
    work: (lot: readonly Row[], at: Date) => Promise<void>,
  ) => {
    const lots = Array.from({ length: Math.ceil(rows.length / LOT) }, (_, n) =>
      rows.slice(n * LOT, (n + 1) * LOT),
    );
    await inLanes(lots, {
      work: (lot) => work(lot, clock()),
      failed: (lot, error) => {
        if (!(error instanceof YouTubeApiError)) broken ??= error;
        else result.lastError = error.message;
        result.unanswered += lot.length;
        result.late += lot.filter((row) => now - row.toldAt.getTime() > LATE_DAYS * DAY).length;
        return Promise.resolve();
      },
      ends: quotaUsedUp,
      budgetMs: deadline - performance.now(),
      signal,
    });
  };

  await inLots(await agedChannels(sql, due), async (lot, at) => {
    const ids = lot.map(({ channelId }) => channelId);
    const shown = await youTube.channels(ids, { signal });
    for (const { id, title, avatarUrl } of shown) {
      const face = { channelId: id, displayName: title, avatarUrl: channelAvatarUrl(avatarUrl) };
      await refreshChannel(sql, face, at);
    }
    const subscribers = shown.map(({ id, subscribers: followers }) => ({ id, followers }));
    await recordFollowers(sql, { platform: 'youtube', channels: subscribers, at });
    result.channels += shown.length;
    result.channelsNotShown += lot.length - shown.length;
  });
  await inLots(await agedVideos(sql, due), async (lot, at) => {
    const ids = lot.map(({ videoId }) => videoId);
    const shown = new Map((await youTube.videos(ids, { signal })).map((one) => [one.id, one]));
    for (const { videoId, channelId } of lot) {
      const video = shown.get(videoId);
      if (video) await recordVideo(sql, video, at);
      else await videoGone(sql, { channelId, videoId, at });
    }
    result.videos += shown.size;
    result.videosGone += lot.length - shown.size;
  });
  if (broken) throw broken;
  return result;
}

export const youTubeRefreshJob = (deps: YouTubeRefreshDeps) =>
  defineJob<Record<string, never>>({
    name: 'youtube-refresh',
    cron: '23 * * * *',
    retryLimit: 1,
    retryDelaySeconds: 60,
    handler: async (_payload, { log, signal }) => {
      const refreshed = await refreshYouTube(deps, signal);
      if (refreshed.unanswered > 0) {
        // Not a failure of the job: there are days left, and each hour is another try.
        log.warn(refreshed, 'YouTube did not answer about what is to be refreshed');
      } else if (Object.values(refreshed).some(Boolean)) {
        log.info(refreshed, 'refreshed what YouTube had told us');
      }
      if (refreshed.late === 0) {
        await deps.alerter.clear(YOUTUBE_REFRESH_ALERT);
        return;
      }
      await deps.alerter.raise({
        key: YOUTUBE_REFRESH_ALERT,
        title: 'YouTube has not answered for days: channels and videos are about to be deleted',
        detail: {
          olderThanDays: LATE_DAYS,
          channelsAndVideos: refreshed.late,
          lastError: refreshed.lastError,
        },
      });
    },
  });
