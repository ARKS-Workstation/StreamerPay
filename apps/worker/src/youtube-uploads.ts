import {
  delayUploadPolls,
  dueUploadPolls,
  listGameDetection,
  recordFollowers,
  recordUploadPolls,
  recordVideo,
  videosOnRecord,
  type DuePoll,
} from '@sp/db';
import { matchVideo } from '@sp/domain';
import { YouTubeApiError, type YouTubeApi } from '@sp/integrations';
import type postgres from 'postgres';

import { defineJob } from './jobs';
import { inLanes } from './lanes';

/**
 * Once a day, a look at each channel's latest uploads, for what no notice told us of (plan 10.2):
 * one `playlistItems.list` call per channel, and one `channels.list` call per fifty for where their
 * uploads are listed. Of the uploads, those are looked up that are new since the last time, or that
 * name a game of ours and are not on record: their notice was lost, or a game was named since. The
 * others are not kept or logged in any way (10.6).
 */

const HOUR = 3_600_000;

/** A video may take YouTube some hours to list after the time it says it was published. */
const OVERLAP_HOURS = 6;

/** Channels looked at in one run, and in one go. */
const BATCH = 500;
const LOT = 50;

export interface UploadPollDeps {
  sql: postgres.Sql;
  youTube: Pick<YouTubeApi, 'channels' | 'uploads' | 'videos'>;
  clock?: () => Date;
  /** A run starts nothing new after this long. */
  budgetMs?: number;
}

export interface UploadPoll {
  /** Channels whose uploads were looked through, and those YouTube did not answer about. */
  channels: number;
  failed: number;
  /** Videos looked up, and how many of ours that brought which were not on record. */
  looked: number;
  found: number;
}

/** Looks through the uploads of the channels that are due; what it does not reach stays due. */
export async function pollUploads(deps: UploadPollDeps, signal?: AbortSignal): Promise<UploadPoll> {
  const clock = deps.clock ?? (() => new Date());
  const deadline = performance.now() + (deps.budgetMs ?? 5 * 60_000);
  const total: UploadPoll = { channels: 0, failed: 0, looked: 0, found: 0 };
  const due = await dueUploadPolls(deps.sql, { now: clock(), limit: BATCH });
  for (let from = 0; from < due.length; from += LOT) {
    const lot = due.slice(from, from + LOT);
    const budgetMs = deadline - performance.now();
    const polled = await pollLot({ ...deps, clock, budgetMs }, lot, signal);
    total.channels += polled.channels;
    total.failed += polled.failed;
    total.looked += polled.looked;
    total.found += polled.found;
    // Whatever kept it from finishing this lot would keep it from the next.
    if (polled.channels + polled.failed < lot.length) break;
  }
  return total;
}

async function pollLot(
  { sql, youTube, clock, budgetMs }: Required<UploadPollDeps>,
  lot: readonly DuePoll[],
  signal?: AbortSignal,
): Promise<UploadPoll> {
  const at = clock();
  const games = await listGameDetection(sql);
  const ids = lot.map(({ channelId }) => channelId);
  const listed = await youTube.channels(ids, { signal });
  const subscribers = listed.map(({ id, subscribers: followers }) => ({ id, followers }));
  await recordFollowers(sql, { platform: 'youtube', channels: subscribers, at });
  const playlists = new Map(listed.map(({ id, uploads }) => [id, uploads]));
  const polled: string[] = [];
  /** The videos to look up, and whether each is on record already. */
  const news = new Map<string, boolean>();
  let failed = 0;
  let lastError: unknown;

  await inLanes(lot, {
    work: async ({ channelId, polledAt }) => {
      // A channel YouTube does not show has no uploads.
      const playlist = playlists.get(channelId);
      const uploads = playlist ? await youTube.uploads(playlist, { signal }) : [];
      const videoIds = uploads.map(({ videoId }) => videoId);
      const known = new Set(await videosOnRecord(sql, { channelId, videoIds }));
      // The first time, all of them are new.
      const since = polledAt ? polledAt.getTime() - OVERLAP_HOURS * HOUR : 0;
      for (const { videoId, title, description, publishedAt } of uploads) {
        const fresh = !publishedAt || publishedAt.getTime() >= since;
        const named = () => matchVideo({ title, description, tags: [] }, games) !== null;
        if (fresh || (!known.has(videoId) && named())) news.set(videoId, known.has(videoId));
      }
      polled.push(channelId);
    },
    failed: async ({ channelId }, error) => {
      failed += 1;
      lastError = error;
      await delayUploadPolls(sql, { channelIds: [channelId], at });
    },
    ends: quotaUsedUp,
    budgetMs,
    signal,
  });
  if (polled.length === 0 && lastError) throw lastError;

  let found = 0;
  try {
    for (const video of await youTube.videos([...news.keys()], { signal })) {
      const written = await recordVideo(sql, video, at);
      if (written === 'ours' && !news.get(video.id)) found += 1;
    }
  } catch (error) {
    await delayUploadPolls(sql, { channelIds: polled, at });
    throw error;
  }
  // Only now that what was found is on record are these channels done with for the day.
  await recordUploadPolls(sql, { channelIds: polled, at });
  return { channels: polled.length, failed, looked: news.size, found };
}

/** Nothing more can be asked of YouTube for now. */
export const quotaUsedUp = (error: unknown): boolean =>
  error instanceof YouTubeApiError && error.quotaUsedUp;

export const uploadPollJob = (deps: UploadPollDeps) =>
  defineJob<Record<string, never>>({
    name: 'youtube-upload-poll',
    // Every channel is due once a day, at its own time.
    cron: '8-59/10 * * * *',
    retryLimit: 1,
    retryDelaySeconds: 60,
    expireInSeconds: 480,
    handler: async (_payload, { log, signal }) => {
      try {
        const polled = await pollUploads(deps, signal);
        if (polled.channels + polled.failed > 0) log.info(polled, 'looked through the uploads');
      } catch (error) {
        if (!quotaUsedUp(error)) throw error;
        // They stay due, and there is an alert about the quota.
        log.warn({ err: error }, 'no quota is left to look through the uploads');
      }
    },
  });
