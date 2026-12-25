import { TOP_FIT } from '@sp/config';
import type postgres from 'postgres';

/**
 * Whom we offer a call with a founder (plan 9.1, T35, P35): a creator of the full tier with many
 * followers, or with many viewers on their streams of our games. Both are numbers that the platforms
 * give, and nothing about who follows or watches (Privacy Policy 14.10).
 */

type Sql = postgres.Sql | postgres.TransactionSql;

const DAY = 86_400_000;

/** Twitch is asked once a week how many follow a channel, and the next day when it gave no answer. */
const ASK_AGAIN_DAYS = 7;

/**
 * The Twitch channels that we watch whose followers are to be counted by now, those never asked about
 * first: only of creators whom that could get the offer.
 */
export async function dueFollowerCounts(
  sql: Sql,
  { now, limit }: { now: Date; limit: number },
): Promise<string[]> {
  const due = await sql<{ id: string }[]>`
    SELECT ch.platform_channel_id AS id
    FROM channels ch JOIN creators c ON c.id = ch.creator_id
    JOIN eventsub_subscriptions s ON s.type = 'stream.online' AND s.wanted
      AND s.twitch_user_id = ch.platform_channel_id
    LEFT JOIN dashboard_settings d ON d.creator_id = c.id
    WHERE ch.platform = 'twitch' AND c.tier = 'full' AND c.status IN ('active', 'paused')
      AND coalesce(d.call_offer, true)
      AND (ch.followers_at IS NULL
        OR ch.followers_at <= ${new Date(now.getTime() - ASK_AGAIN_DAYS * DAY)})
    ORDER BY ch.followers_at NULLS FIRST, ch.id LIMIT ${limit}
  `;
  return due.map(({ id }) => id);
}

/**
 * What a platform said at `at`: the followers of each channel, null when it keeps them to itself. A
 * channel that is being changed is passed over: the next look says it again.
 */
export async function recordFollowers(
  sql: Sql,
  {
    platform,
    channels,
    at,
  }: {
    platform: 'twitch' | 'youtube';
    channels: readonly { id: string; followers: number | null }[];
    at: Date;
  },
): Promise<void> {
  if (channels.length === 0) return;
  await sql`
    WITH free AS (
      SELECT ch.id, told.followers
      FROM channels ch
      JOIN unnest(${channels.map(({ id }) => id)}::text[],
                  ${channels.map(({ followers }) => followers)}::int[]) AS told (id, followers)
        ON told.id = ch.platform_channel_id
      WHERE ch.platform = ${platform}
      FOR NO KEY UPDATE OF ch SKIP LOCKED
    )
    UPDATE channels ch SET followers = free.followers, followers_at = ${at}
    FROM free WHERE ch.id = free.id
  `;
}

/** Twitch gave no answer about a channel: what we know of it stays, and it is asked tomorrow. */
export async function followersUnanswered(sql: Sql, channelId: string, now: Date): Promise<void> {
  await sql`
    UPDATE channels SET followers_at = ${new Date(now.getTime() - (ASK_AGAIN_DAYS - 1) * DAY)}
    WHERE platform = 'twitch' AND platform_channel_id = ${channelId}
  `;
}

/** Whether their dashboard offers a creator a call, until they close the offer. */
export async function offersCall(sql: Sql, creatorId: string): Promise<boolean> {
  const [row] = await sql<{ offered: boolean }[]>`
    SELECT c.tier = 'full' AND coalesce(d.call_offer, true) AND (
      EXISTS (
        SELECT FROM channels WHERE creator_id = c.id AND followers >= ${TOP_FIT.followers}
      ) OR EXISTS (
        SELECT FROM streams WHERE creator_id = c.id AND viewer_looks > 0
        HAVING sum(viewers_seen) >= ${TOP_FIT.viewers} * sum(viewer_looks)
      )
    ) AS offered
    FROM creators c LEFT JOIN dashboard_settings d ON d.creator_id = c.id
    WHERE c.id = ${creatorId}
  `;
  return row?.offered ?? false;
}
