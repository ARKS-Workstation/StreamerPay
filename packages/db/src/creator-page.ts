import { channelPageUrl, shownChannelName } from '@sp/domain';
import type postgres from 'postgres';

import { creatorPageCode } from './codes';

/** A streamer's channel, as their page links to it. */
export interface CreatorPageChannel {
  platform: 'twitch' | 'youtube';
  /** Twitch only: its addresses are written with it. */
  login: string | null;
  /** The channel's own page on its platform. */
  url: string;
}

/** What `/c/<handle>` shows of a streamer (plan 9.9, Creator Terms 24.2), and nothing else. */
export interface CreatorPage {
  creatorId: string;
  handle: string;
  /** Their channel's name, or their handle when it has none that can be read. */
  name: string;
  /** Their primary code, which the page applies. */
  code: string;
  /** In the order they proved them. */
  channels: CreatorPageChannel[];
  /** Where the platform keeps their channel's picture. */
  avatarUrl: string | null;
}

/**
 * The streamer's page at `handle`, or null when there is none (`creatorPageCode`). The name and
 * picture are those of the first channel they proved, or of the next one that has any.
 */
export async function creatorPage(sql: postgres.Sql, handle: string): Promise<CreatorPage | null> {
  const code = await creatorPageCode(sql, handle);
  if (!code) return null;
  const proved = await sql<
    {
      platform: 'twitch' | 'youtube';
      platformChannelId: string;
      login: string | null;
      displayName: string | null;
      avatarUrl: string | null;
    }[]
  >`
    SELECT platform, platform_channel_id AS "platformChannelId", login,
           display_name AS "displayName", avatar_url AS "avatarUrl"
    FROM channels WHERE creator_id = ${code.creatorId}
    ORDER BY verified_at, id
  `;
  const names = proved.map((channel) => shownChannelName(channel.displayName));
  return {
    creatorId: code.creatorId,
    handle,
    name: names.find((name) => name !== null) ?? handle,
    code: code.code,
    channels: proved.flatMap((channel) => {
      const url = channelPageUrl(channel);
      return url ? [{ platform: channel.platform, login: channel.login, url }] : [];
    }),
    avatarUrl: proved.find((channel) => channel.avatarUrl)?.avatarUrl ?? null,
  };
}
