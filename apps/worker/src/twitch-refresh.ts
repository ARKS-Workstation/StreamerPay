import { refreshTwitchChannels, watchedChannels } from '@sp/db';
import { channelAvatarUrl, readTwitchLogin } from '@sp/domain';
import type { TwitchHelix } from '@sp/integrations';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/**
 * Once an hour, what Twitch calls the channels we watch (plan 9.9). A streamer who renames their
 * channel gets a new address there, and their page here has to link to it and play it from then on,
 * without them signing in again. One Get Users call for every hundred channels, by the ID that
 * never changes. A channel that Twitch does not give, because it was closed or banned, stays as it
 * was; one whose owner has disconnected us at Twitch is not asked about.
 */

export interface TwitchRefreshDeps {
  sql: postgres.Sql;
  helix: Pick<TwitchHelix, 'users'>;
  clock?: () => Date;
}

export interface TwitchRefresh {
  channels: number;
  /** Channels Twitch did not give. */
  missing: number;
  /** Channels with a new name or picture. */
  changed: number;
}

export async function refreshTwitch(
  { sql, helix, clock = () => new Date() }: TwitchRefreshDeps,
  signal?: AbortSignal,
): Promise<TwitchRefresh> {
  const seenAt = clock();
  const ids = (await watchedChannels(sql)).map(({ twitchUserId }) => twitchUserId);
  const users = await helix.users({ ids }, { signal });
  const changed = await refreshTwitchChannels(
    sql,
    users.map(({ id, login, displayName, avatarUrl }) => ({
      twitchUserId: id,
      login: readTwitchLogin(login),
      displayName,
      avatarUrl: channelAvatarUrl(avatarUrl),
    })),
    seenAt,
  );
  return { channels: ids.length, missing: ids.length - users.length, changed };
}

export const twitchRefreshJob = (deps: TwitchRefreshDeps) =>
  defineJob<Record<string, never>>({
    name: 'twitch-channel-refresh',
    cron: '41 * * * *',
    retryLimit: 2,
    retryDelaySeconds: 60,
    expireInSeconds: 300,
    handler: async (_payload, { log, signal }) => {
      log.info(await refreshTwitch(deps, signal), 'asked Twitch what our channels are called');
    },
  });
