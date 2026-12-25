import type postgres from 'postgres';

import { AccountChangeError, changeAccount, type AccountChange } from './account-change';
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
 * had stored: `limit` at most. Their streamers keep their account, code and money, hear of it on
 * their dashboard (`youTubeState`), and can prove a channel again. Says how many there were.
 */
export async function dropAgedChannels(
  sql: postgres.Sql,
  { before, now, limit }: { before: Date; now: Date; limit: number },
): Promise<number> {
  // How many are subscribed can be older than the channel's name, which a sign-in tells us too.
  await sql`
    UPDATE channels SET followers = NULL, followers_at = NULL
    WHERE id IN (
      SELECT id FROM channels WHERE platform = 'youtube' AND followers_at < ${before}
      FOR NO KEY UPDATE SKIP LOCKED
    )
  `;
  const aged = await sql<{ id: string; creatorId: string; channelId: string }[]>`
    SELECT id, creator_id AS "creatorId", platform_channel_id AS "channelId" FROM channels
    WHERE platform = 'youtube' AND ${sql.unsafe(TOLD)} < ${before}
    ORDER BY ${sql.unsafe(TOLD)}, id
    LIMIT ${limit}
  `;
  let dropped = 0;
  for (const { id, creatorId, channelId } of aged) {
    await sql.begin(async (tx) => {
      // The streamer before their channel, as a sign-in takes them.
      await tx`SELECT 1 FROM creators WHERE id = ${creatorId} FOR NO KEY UPDATE`;
      // It may have been refreshed, or proved again, since the look.
      const gone = await tx`
        DELETE FROM channels WHERE id = ${id} AND ${tx.unsafe(TOLD)} < ${before}
      `;
      if (gone.count === 0) return;
      await forgetYouTubeChannel(tx, { channelId, now });
      await tx`UPDATE creators SET youtube_dropped_at = ${now} WHERE id = ${creatorId}`;
      dropped += 1;
    });
  }
  return dropped;
}

/**
 * Stops watching a YouTube channel because its owner wrote to us and asked (Creator Terms 25.5,
 * Privacy Policy 14.12): there is no switch for that at YouTube, as there is at Twitch. What we know
 * of the channel goes with it, and its owner can prove it again.
 */
export function stopWatchingYouTube(
  sql: postgres.Sql,
  { channelId, ...change }: Omit<AccountChange, 'requestId'> & { channelId: string },
): Promise<void> {
  const { creatorId, now } = change;
  return changeAccount(sql, change, 'creator.stop_watching', async (tx) => {
    const gone = await tx`
      DELETE FROM channels
      WHERE creator_id = ${creatorId} AND platform = 'youtube' AND platform_channel_id = ${channelId}
    `;
    if (gone.count === 0) throw new AccountChangeError('no_change');
    await forgetYouTubeChannel(tx, { channelId, now });
    return { before: { watched: 'youtube' }, after: { watched: null }, result: undefined };
  });
}

/** How long their dashboard says that it was dropped, unless they prove one again sooner. */
const DROPPED_NOTE_DAYS = 30;

/** How a streamer stands with YouTube, for their dashboard. */
export interface YouTubeState {
  /** They have a channel there that we know is theirs. */
  connected: boolean;
  /** We dropped one lately (`dropAgedChannels`), and they have proved none since. */
  dropped: boolean;
}

export async function youTubeState(
  sql: postgres.Sql,
  { creatorId, now }: { creatorId: string; now: Date },
): Promise<YouTubeState> {
  const noted = new Date(now.getTime() - DROPPED_NOTE_DAYS * 86_400_000);
  const [row] = await sql<YouTubeState[]>`
    SELECT EXISTS (SELECT 1 FROM channels ch
                   WHERE ch.creator_id = c.id AND ch.platform = 'youtube') AS connected,
           coalesce(c.youtube_dropped_at > ${noted}, false) AS dropped
    FROM creators c WHERE c.id = ${creatorId}
  `;
  return row ?? { connected: false, dropped: false };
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
