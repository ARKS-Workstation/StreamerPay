import { dueFollowerCounts, followersUnanswered, recordFollowers } from '@sp/db';
import { TwitchApiError, TwitchRateLimitedError, type TwitchHelix } from '@sp/integrations';
import type postgres from 'postgres';

import { defineJob } from './jobs';
import { inLanes } from './lanes';

/**
 * Once a week, how many follow a creator's Twitch channel (plan 9.1, P35): with enough of them, their
 * dashboard offers a call with a founder. Twitch takes one call for each channel. YouTube's subscribers
 * come with the daily look at a channel's uploads (`youtube-uploads.ts`).
 */

/** Channels in one run, well within the 800 calls a minute. */
const LOT = 200;

export interface FollowerDeps {
  sql: postgres.Sql;
  helix: Pick<TwitchHelix, 'followers'>;
  clock?: () => Date;
  /** Nothing new is asked after this long. What is left is the next run's. */
  budgetMs?: number;
}

export interface FollowerCounts {
  counted: number;
  /** Channels that Twitch gave no answer about. They are asked about tomorrow. */
  unanswered: number;
}

export async function countFollowers(
  { sql, helix, clock = () => new Date(), budgetMs = 60_000 }: FollowerDeps,
  signal?: AbortSignal,
): Promise<FollowerCounts> {
  const at = clock();
  const counts: FollowerCounts = { counted: 0, unanswered: 0 };
  let broken: unknown;
  await inLanes(await dueFollowerCounts(sql, { now: at, limit: LOT }), {
    work: async (id) => {
      const followers = await helix.followers(id, { signal });
      await recordFollowers(sql, { platform: 'twitch', channels: [{ id, followers }], at });
      counts.counted += 1;
    },
    failed: async (id, error) => {
      if (signal?.aborted) return;
      if (!(error instanceof TwitchApiError)) broken ??= error;
      counts.unanswered += 1;
      await followersUnanswered(sql, id, at);
    },
    ends: (error) => error instanceof TwitchRateLimitedError,
    budgetMs,
    signal,
  });
  if (broken) throw broken;
  return counts;
}

export const followerCountJob = (deps: FollowerDeps) =>
  defineJob<Record<string, never>>({
    name: 'twitch-followers',
    cron: '23 * * * *',
    retryLimit: 0,
    retryDelaySeconds: 60,
    expireInSeconds: 120,
    handler: async (_payload, { log, signal }) => {
      const counts = await countFollowers(deps, signal);
      if (counts.counted + counts.unanswered > 0) log.info(counts, 'counted followers on Twitch');
    },
  });
