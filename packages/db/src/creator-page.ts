import { CREATOR_PAGE_VIDEOS } from '@sp/config';
import { channelPageUrl, shownVideoTitle, streamerName, videoPageUrl } from '@sp/domain';
import type postgres from 'postgres';

import { creatorChannels } from './channels';
import { creatorPageCode, hasPage } from './codes';
import { inviteWorks } from './invites';
import { pagePartDown, takenOffPage, type PageTakedown } from './page-takedowns';
import { showsItsGame } from './stream-game';
import { isDoubtful } from './videos';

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
  /** Where the platform keeps their channel's picture; null while a founder has taken it down. */
  avatarUrl: string | null;
  /** They can invite other streamers, so their page has the link for it (12.2). */
  invites: boolean;
}

/**
 * The streamer's page at `handle`, or null when there is none (`hasPage`). The name and picture are
 * those of the first channel they proved, or of the next one that has any.
 */
export async function creatorPage(sql: postgres.Sql, handle: string): Promise<CreatorPage | null> {
  const code = await creatorPageCode(sql, handle);
  if (!code) return null;
  const { creatorId } = code;
  const [channels, invites] = await Promise.all([
    channelsOf(sql, creatorId, handle),
    inviteWorks(sql, creatorId),
  ]);
  return { creatorId, handle, code: code.code, ...channels, invites };
}

async function channelsOf(
  sql: postgres.Sql,
  creatorId: string,
  handle: string,
): Promise<Pick<CreatorPage, 'name' | 'channels' | 'avatarUrl'>> {
  const [proved, [picture]] = await Promise.all([
    creatorChannels(sql, creatorId),
    sql<{ down: boolean }[]>`
      SELECT ${pagePartDown(sql, 'picture')} AS down FROM creators WHERE id = ${creatorId}
    `,
  ]);
  return {
    name: streamerName(proved, handle),
    channels: proved.flatMap((channel) => {
      const url = channelPageUrl(channel);
      return url ? [{ platform: channel.platform, login: channel.login, url }] : [];
    }),
    avatarUrl: picture?.down
      ? null
      : (proved.find((channel) => channel.avatarUrl)?.avatarUrl ?? null),
  };
}

/** The stream that a streamer's page can play. */
export interface CreatorPageStream {
  /** Their Twitch channel's name in Twitch's addresses. */
  login: string;
  /** The game of ours that it shows now, when we know. */
  game: { slug: string; title: string } | null;
}

/**
 * The stream on a streamer's page, while they are live on Twitch (plan 9.9); null when they are
 * not, or have no page. Someone with two Twitch channels is live on one of them, and only a stream
 * of our games says which (plan 10.6): without that, none is shown rather than the wrong one.
 */
export async function creatorPageStream(
  sql: postgres.Sql,
  handle: string,
): Promise<CreatorPageStream | null> {
  const channels = await sql<
    { login: string | null; ours: boolean; slug: string | null; title: string | null }[]
  >`
    SELECT ch.login, streams.id IS NOT NULL AS ours, g.slug, g.title
    FROM creators
    JOIN live_status l ON l.creator_id = creators.id AND l.platform = 'twitch' AND l.is_live
    JOIN channels ch ON ch.creator_id = creators.id AND ch.platform = 'twitch'
    LEFT JOIN streams
      ON streams.platform = 'twitch' AND streams.platform_channel_id = ch.platform_channel_id
        AND streams.creator_id = creators.id AND streams.ended_at IS NULL
    LEFT JOIN games g ON g.id = streams.game_id AND ${showsItsGame(sql)}
    WHERE creators.handle = ${handle} AND ${hasPage(sql)}
    ORDER BY streams.started_at DESC NULLS LAST, ch.verified_at, ch.id
  `;
  const [on, another] = channels;
  if (!on?.login || (another && !on.ours)) return null;
  const { login, slug, title } = on;
  return { login, game: slug !== null && title !== null ? { slug, title } : null };
}

/** A video about one of our games on a streamer's channel. */
export interface CreatorPageVideo {
  id: string;
  /** Its own page on YouTube. */
  url: string;
  /** Null when its title has nothing to read. */
  title: string | null;
  /** The game it is about, when we know which. */
  game: string | null;
  publishedAt: Date | null;
}

/** The latest videos about our games on a streamer's channels, without those taken down. */
export async function creatorPageVideos(
  sql: postgres.Sql,
  creatorId: string,
): Promise<CreatorPageVideo[]> {
  const videos = await sql<Omit<CreatorPageVideo, 'url'>[]>`
    SELECT videos.platform_video_id AS id, videos.title, g.title AS game,
           videos.published_at AS "publishedAt"
    FROM creators JOIN videos ON videos.creator_id = creators.id
    LEFT JOIN games g ON g.id = videos.game_id
    WHERE creators.id = ${creatorId} AND NOT ${isDoubtful(sql)} AND NOT ${pagePartDown(sql, 'video')}
    ORDER BY videos.published_at DESC NULLS LAST, videos.id DESC
    LIMIT ${CREATOR_PAGE_VIDEOS}
  `;
  return videos.map((video) => ({
    ...video,
    url: videoPageUrl(video.id),
    title: shownVideoTitle(video.title),
  }));
}

/** A streamer's page as a founder looks at it once somebody has reported it (Creator Terms 24.5). */
export interface ReportedPage extends Pick<
  CreatorPage,
  'creatorId' | 'handle' | 'name' | 'channels'
> {
  status: 'active' | 'paused' | 'suspended' | 'closed';
  /** Where to write to the streamer; null once their account is gone. */
  email: string | null;
  /** Whether anybody can open it now. */
  open: boolean;
  hasPicture: boolean;
  videos: CreatorPageVideo[];
  off: PageTakedown[];
}

/** The page at `handle`, open or not; null when no streamer has that handle. */
export async function reportedPage(
  sql: postgres.Sql,
  handle: string,
): Promise<ReportedPage | null> {
  const [creator] = await sql<Pick<ReportedPage, 'creatorId' | 'status' | 'email' | 'open'>[]>`
    SELECT creators.id AS "creatorId", creators.status, u.email, ${hasPage(sql)} AS open
    FROM creators LEFT JOIN users u ON u.id = creators.user_id AND u.deleted_at IS NULL
    WHERE creators.handle = ${handle}
  `;
  if (!creator) return null;
  const { creatorId } = creator;
  const [{ name, channels, avatarUrl }, videos, off] = await Promise.all([
    channelsOf(sql, creatorId, handle),
    creatorPageVideos(sql, creatorId),
    takenOffPage(sql, creatorId),
  ]);
  return { ...creator, handle, name, channels, hasPicture: avatarUrl !== null, videos, off };
}
