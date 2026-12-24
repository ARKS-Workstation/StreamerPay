import { dueTiers, settleTier, tiersWaiting, tierUnanswered, type Alerter } from '@sp/db';
import type { TierVerdict } from '@sp/domain';
import {
  TwitchApiError,
  TwitchRateLimitedError,
  YouTubeApiError,
  type CallOptions,
  type TwitchHelix,
  type YouTubeApi,
} from '@sp/integrations';
import type postgres from 'postgres';

import { defineJob } from './jobs';
import { inLanes } from './lanes';
import { quotaUsedUp } from './youtube-uploads';

/**
 * Gives new streamers their tier (plan 9.2, P14). They have signed up as `limited`, with a code and
 * links that work, and within a minute their channel's platform is asked how old it is and when its
 * last video was published. While it does not answer they stay as they are, and it is asked again.
 * No page tells a streamer any of this.
 */

/** Channels in one run: what one call gives of YouTube, and well within Twitch's rate limit. */
const LOT = 50;

/** Once a platform has not answered about a streamer for this long, the founders hear of it. */
const LATE_HOURS = 24;

/** A channel that its platform shows. */
export interface ShownChannel {
  id: string;
  madeAt: Date | null;
  lastVideoAt: (options: CallOptions) => Promise<Date | null>;
}

/** Where a channel's age and videos are asked for. */
export interface TierSource {
  platform: 'twitch' | 'youtube';
  name: string;
  /** Whether it shows all that a channel published. */
  showsAll: boolean;
  /** Those of these channels that it shows. */
  channels: (ids: readonly string[], options: CallOptions) => Promise<ShownChannel[]>;
}

/** One call for all of them and one for each: 51 of the 800 a minute. */
export const twitchTiers = (helix: Pick<TwitchHelix, 'users' | 'latestVideoAt'>): TierSource => ({
  platform: 'twitch',
  name: 'Twitch',
  // It keeps past broadcasts only for those who ask it to.
  showsAll: false,
  channels: async (ids, options) =>
    (await helix.users({ ids }, options)).map(({ id, createdAt }) => ({
      id,
      madeAt: createdAt,
      lastVideoAt: (more) => helix.latestVideoAt(id, more),
    })),
});

/** The same calls, for one unit of the quota each. */
export const youTubeTiers = (youTube: Pick<YouTubeApi, 'channels' | 'uploads'>): TierSource => ({
  platform: 'youtube',
  name: 'YouTube',
  showsAll: true,
  channels: async (ids, options) =>
    (await youTube.channels(ids, options)).map(({ id, createdAt, uploads }) => ({
      id,
      madeAt: createdAt,
      lastVideoAt: async (more) => {
        const videos = uploads ? await youTube.uploads(uploads, more) : [];
        const times = videos.flatMap(({ publishedAt }) => publishedAt?.getTime() ?? []);
        return times.length > 0 ? new Date(Math.max(...times)) : null;
      },
    })),
});

export interface TierDeps {
  sql: postgres.Sql;
  source: TierSource;
  alerter: Pick<Alerter, 'raise' | 'clear'>;
  clock?: () => Date;
  /** Nothing new is asked after this long. What is left is the next run's. */
  budgetMs?: number;
}

/** What a run found; no streamer is named, for the log. */
export interface TierRun extends Record<TierVerdict, number> {
  /** Channels the platform gave no answer about, and what it said instead. */
  unanswered: number;
  lastError: string | null;
}

/** Asks about the channels that are due. */
export async function assignTiers(
  { sql, source, clock = () => new Date(), budgetMs = 45_000 }: Omit<TierDeps, 'alerter'>,
  signal?: AbortSignal,
): Promise<TierRun> {
  const { platform, showsAll } = source;
  const at = clock();
  const run: TierRun = { full: 0, limited: 0, open: 0, unanswered: 0, lastError: null };
  const due = await dueTiers(sql, { platform, now: at, limit: LOT });
  let broken: unknown;
  const failed = async (channelIds: readonly string[], error: unknown): Promise<void> => {
    if (signal?.aborted) return;
    if (error instanceof TwitchApiError || error instanceof YouTubeApiError) {
      run.lastError = error.message;
    } else broken ??= error;
    run.unanswered += channelIds.length;
    await tierUnanswered(sql, { platform, channelIds, at });
  };

  // One call for all of them, so it fails for all of them.
  const shown =
    due.length > 0
      ? await source.channels(due, { signal }).catch(async (error: unknown) => {
          await failed(due, error);
          return null;
        })
      : null;
  if (shown) {
    const channels = new Map(shown.map((channel) => [channel.id, channel]));
    await inLanes(due, {
      work: async (channelId) => {
        const channel = channels.get(channelId);
        const verdict = await settleTier(sql, {
          ...{ platform, channelId, showsAll, at },
          madeAt: channel?.madeAt ?? null,
          lastVideoAt: (await channel?.lastVideoAt({ signal })) ?? null,
        });
        if (verdict) run[verdict] += 1;
      },
      failed: (channelId, error) => failed([channelId], error),
      ends: (error) => quotaUsedUp(error) || error instanceof TwitchRateLimitedError,
      budgetMs,
      signal,
    });
  }
  if (broken) throw broken;
  return run;
}

export const tierJob = (deps: TierDeps) => {
  const { sql, source, alerter, clock = () => new Date() } = deps;
  const { platform, name } = source;
  const alert = `tier_unanswered:${platform}`;
  return defineJob<Record<string, never>>({
    name: `${platform}-tier`,
    cron: '* * * * *',
    // A run every minute is a retry already.
    retryLimit: 0,
    retryDelaySeconds: 1,
    expireInSeconds: 300,
    handler: async (_payload, { log, signal }) => {
      const run = await assignTiers(deps, signal);
      if (run.unanswered > 0) log.warn(run, `${name} did not answer about new streamers`);
      else if (run.full + run.limited + run.open > 0) log.info(run, 'gave new streamers a tier');

      const before = new Date(clock().getTime() - LATE_HOURS * 3_600_000);
      const { waiting, since } = await tiersWaiting(sql, { platform, before });
      if (waiting === 0) await alerter.clear(alert);
      else if (run.unanswered > 0) {
        await alerter.raise({
          key: alert,
          title: `${name} has not answered for a day about new streamers: they stay limited`,
          detail: { streamers: waiting, since: since?.toISOString() ?? null, error: run.lastError },
        });
      }
    },
  });
};
