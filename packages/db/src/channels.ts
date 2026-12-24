import type postgres from 'postgres';

/** A channel a creator has proved is theirs. */
export interface CreatorChannel {
  platform: 'twitch' | 'youtube';
  platformChannelId: string;
  /** Twitch only: its addresses are written with it. */
  login: string | null;
  displayName: string | null;
  avatarUrl: string | null;
}

/** A creator's channels, in the order they proved them. */
export async function creatorChannels(
  sql: postgres.Sql | postgres.TransactionSql,
  creatorId: string,
): Promise<CreatorChannel[]> {
  return sql<CreatorChannel[]>`
    SELECT platform, platform_channel_id AS "platformChannelId", login,
           display_name AS "displayName", avatar_url AS "avatarUrl"
    FROM channels WHERE creator_id = ${creatorId}
    ORDER BY verified_at, id
  `;
}
