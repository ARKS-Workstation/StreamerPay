import type postgres from 'postgres';

/** What Twitch calls a channel now, and its picture. */
export interface TwitchChannelFacts {
  twitchUserId: string;
  /** Its name in Twitch's addresses; null when it is none that an address could have. */
  login: string | null;
  displayName: string;
  avatarUrl: string | null;
}

/**
 * Writes down what Twitch said about streamers' channels at `seenAt`, and says how many had
 * changed. A channel that its owner has signed in with since keeps what that brought, which is
 * newer. The streamer's page address and their code never change with it (T8).
 */
export async function refreshTwitchChannels(
  sql: postgres.Sql | postgres.TransactionSql,
  seen: readonly TwitchChannelFacts[],
  seenAt: Date,
): Promise<number> {
  if (seen.length === 0) return 0;
  const changed = await sql`
    UPDATE channels ch
    SET login = now.login, display_name = now.name, avatar_url = now.picture,
        refreshed_at = ${seenAt}
    FROM unnest(
      ${seen.map((one) => one.twitchUserId)}::text[], ${seen.map((one) => one.login)}::text[],
      ${seen.map((one) => one.displayName)}::text[], ${seen.map((one) => one.avatarUrl)}::text[]
    ) AS now (id, login, name, picture)
    WHERE ch.platform = 'twitch' AND ch.platform_channel_id = now.id
      AND COALESCE(ch.refreshed_at, ch.verified_at) <= ${seenAt}
      AND (ch.login, ch.display_name, ch.avatar_url)
        IS DISTINCT FROM (now.login, now.name, now.picture)
  `;
  return changed.count;
}
