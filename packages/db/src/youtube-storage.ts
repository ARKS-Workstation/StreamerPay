import type postgres from 'postgres';

import { forgetYouTubeChannel } from './websub';

/**
 * How old what YouTube told us may get (plan 10.2). YouTube asks everyone who uses its API to
 * refresh what they store within 30 days, or to delete it, and our Privacy Policy promises that
 * (15.6). `channels.refreshed_at` and `videos.refreshed_at` say when it last told us. What it does
 * not show any more, or could not be asked about, goes when its time is over.
 *
 * Twitch's channels are left alone: they are kept while the account is open (policy 7.1).
 */

/** When YouTube last told us of a channel: when it was proved, or refreshed since. */
const TOLD = 'coalesce(refreshed_at, verified_at)';

/** A channel, and when YouTube last told us of it. */
export interface AgedChannel {
  channelId: string;
  toldAt: Date;
}

/** The YouTube channels of open accounts that were last heard of before `before`, oldest first. */
export async function agedChannels(sql: postgres.Sql, before: Date): Promise<AgedChannel[]> {
  const aged = await sql<AgedChannel[]>`
    SELECT ch.platform_channel_id AS "channelId", ${sql.unsafe(TOLD)} AS "toldAt"
    FROM channels ch JOIN creators c ON c.id = ch.creator_id AND c.status <> 'closed'
    WHERE ch.platform = 'youtube' AND ${sql.unsafe(TOLD)} < ${before}
    ORDER BY ${sql.unsafe(TOLD)}, ch.id
  `;
  return [...aged];
}

/** What a channel is called and looks like. */
export interface ChannelFace {
  channelId: string;
  displayName: string;
  /** Already checked (`channelAvatarUrl` in @sp/domain). */
  avatarUrl: string | null;
}

/** What YouTube said of a channel at `at`. The streamer's own page name and code stay as they are. */
export async function refreshChannel(
  sql: postgres.Sql,
  { channelId, displayName, avatarUrl }: ChannelFace,
  at: Date,
): Promise<void> {
  await sql`
    UPDATE channels
    SET display_name = ${displayName}, avatar_url = ${avatarUrl}, refreshed_at = ${at}
    WHERE platform = 'youtube' AND platform_channel_id = ${channelId}
      AND ${sql.unsafe(TOLD)} <= ${at}
  `;
}

/** A video, its channel, and when YouTube last told us of it. */
export interface AgedVideo extends AgedChannel {
  videoId: string;
}

/**
 * The videos on channels we watch that were last looked up before `before`, oldest first.
 * `recordVideo` refreshes one.
 */
export async function agedVideos(sql: postgres.Sql, before: Date): Promise<AgedVideo[]> {
  const aged = await sql<AgedVideo[]>`
    SELECT v.platform_video_id AS "videoId", v.platform_channel_id AS "channelId",
           v.refreshed_at AS "toldAt"
    FROM videos v
    JOIN websub_subscriptions s ON s.channel_id = v.platform_channel_id AND s.wanted
    JOIN creators c ON c.id = s.creator_id AND c.status <> 'closed'
    WHERE v.platform = 'youtube' AND v.refreshed_at < ${before}
    ORDER BY v.refreshed_at, v.id
  `;
  return [...aged];
}

/**
 * Deletes the channels that YouTube last told us of before `before`, with all that watching them
 * had stored: `limit` at most. Their streamers keep their account, code and money, and can prove a
 * channel again. Says how many there were.
 */
export async function dropAgedChannels(
  sql: postgres.Sql,
  { before, now, limit }: { before: Date; now: Date; limit: number },
): Promise<number> {
  const aged = await sql<{ id: string; channelId: string }[]>`
    SELECT id, platform_channel_id AS "channelId" FROM channels
    WHERE platform = 'youtube' AND ${sql.unsafe(TOLD)} < ${before}
    ORDER BY ${sql.unsafe(TOLD)}, id
    LIMIT ${limit}
  `;
  let dropped = 0;
  for (const { id, channelId } of aged) {
    await sql.begin(async (tx) => {
      // It may have been refreshed, or proved again, since the look.
      const gone = await tx`
        DELETE FROM channels WHERE id = ${id} AND ${tx.unsafe(TOLD)} < ${before}
      `;
      if (gone.count === 0) return;
      await forgetYouTubeChannel(tx, { channelId, now });
      dropped += 1;
    });
  }
  return dropped;
}

/** Deletes videos that YouTube last told us of before `before`, `limit` at most; says how many. */
export async function dropAgedVideos(
  sql: postgres.Sql,
  { before, limit }: { before: Date; limit: number },
): Promise<number> {
  const dropped = await sql`
    DELETE FROM videos
    WHERE refreshed_at < ${before} AND id IN (
      SELECT id FROM videos WHERE platform = 'youtube' AND refreshed_at < ${before}
      ORDER BY refreshed_at LIMIT ${limit}
    )
  `;
  return dropped.count;
}
