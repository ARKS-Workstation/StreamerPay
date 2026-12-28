import type { Sql } from 'postgres';

/** What sells well needs in the database (plan 9.11): the milestone, the tier, and who is live. */

/** Makes a streamer a proven seller, as the sale does that brings them there. */
export async function proves(
  sql: Sql,
  creatorId: string,
  { tier = 'full', liveNow = false }: { tier?: 'full' | 'limited'; liveNow?: boolean } = {},
): Promise<void> {
  await sql`
    INSERT INTO funnel_events (subject_id, event, occurred_at, source)
    VALUES (${creatorId}, 'creator.proven_seller', '2025-02-20 12:00Z', 'clearing')
    ON CONFLICT DO NOTHING
  `;
  await sql`UPDATE creators SET tier = ${tier} WHERE id = ${creatorId}`;
  if (liveNow) {
    await sql`
      INSERT INTO dashboard_settings (creator_id, live_now) VALUES (${creatorId}, true)
      ON CONFLICT (creator_id) DO UPDATE SET live_now = true
    `;
  }
}

/** Three of them live with a game: two on Twitch, one with a long name on YouTube. */
export async function sellersLive(sql: Sql, game: string): Promise<void> {
  const now = Date.now();
  const sellers = [
    { name: 'NattySkift', platform: 'twitch', minutes: 10 },
    {
      name: 'The very long channel name of somebody who plays at night',
      platform: 'youtube',
      minutes: 40,
    },
    { name: 'kvallsspel', platform: 'twitch', minutes: 90 },
  ] as const;
  for (const [i, { name, platform, minutes }] of sellers.entries()) {
    const handle = `live_seller_${i + 1}`;
    const channelId = platform === 'twitch' ? `90000010${i}` : `UCliveseller${i}aaaaaaaaaaa`;
    const since = new Date(now - minutes * 60_000);
    const email = `${handle}@example.test`;
    const [user] = await sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    const userId = user?.id ?? '';
    const [creator] = await sql<{ id: string }[]>`
      INSERT INTO creators (user_id, handle) VALUES (${userId}, ${handle}) RETURNING id
    `;
    const creatorId = creator?.id ?? '';
    await sql`
      INSERT INTO terms_acceptances (user_id, document, version, accepted_at)
      VALUES (${userId}, 'creator', '1.0', '2025-01-12 12:00Z')
    `;
    await sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, login,
                            verified_via)
      VALUES (${creatorId}, ${platform}, ${channelId}, ${name},
              ${platform === 'twitch' ? name.toLowerCase() : null}, 'oauth')
    `;
    await proves(sql, creatorId, { liveNow: true });
    await sql`
      INSERT INTO live_status (creator_id, platform, is_live, since)
      VALUES (${creatorId}, ${platform}, true, ${since})
    `;
    if (platform === 'twitch') {
      await sql`
        INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id, game_id,
                             started_at, evidence, refreshed_at)
        SELECT ${creatorId}, 'twitch', ${channelId}, ${`${handle}-stream`}, id, ${since}, '{}',
               now() + interval '1 day'
        FROM games WHERE slug = ${game}
      `;
    } else {
      await sql`
        INSERT INTO websub_subscriptions (creator_id, channel_id)
        VALUES (${creatorId}, ${channelId}) ON CONFLICT DO NOTHING
      `;
      // Its title names the game, which is what puts a stream on YouTube there.
      const seen = [{ by: 'title', game, at: since.toISOString() }];
      await sql`
        INSERT INTO videos (creator_id, platform, platform_channel_id, platform_video_id, game_id,
                            evidence)
        SELECT ${creatorId}, 'youtube', ${channelId}, ${`${handle}-vid`}, id, ${sql.json({ seen })}
        FROM games WHERE slug = ${game}
      `;
      await sql`
        INSERT INTO youtube_broadcasts (platform_video_id, channel_id, started_at, checked_at,
                                        next_check_at)
        VALUES (${`${handle}-vid`}, ${channelId}, ${since}, now(), now() + interval '1 day')
      `;
    }
  }
}

/** They stop streaming: the game's page is without them again. */
export async function sellersGone(sql: Sql): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    const whose = tx`(SELECT id FROM creators WHERE handle LIKE 'live_seller_%')`;
    await tx`DELETE FROM youtube_broadcasts WHERE platform_video_id LIKE 'live_seller_%'`;
    await tx`DELETE FROM websub_subscriptions WHERE creator_id IN ${whose}`;
    await tx`DELETE FROM videos WHERE creator_id IN ${whose}`;
    await tx`DELETE FROM streams WHERE creator_id IN ${whose}`;
    await tx`DELETE FROM live_status WHERE creator_id IN ${whose}`;
    await tx`DELETE FROM dashboard_settings WHERE creator_id IN ${whose}`;
    await tx`DELETE FROM funnel_events WHERE subject_id IN ${whose}`;
    await tx`DELETE FROM channels WHERE creator_id IN ${whose}`;
    await tx`
      DELETE FROM terms_acceptances
      WHERE user_id IN (SELECT user_id FROM creators WHERE handle LIKE 'live_seller_%')
    `;
    await tx`DELETE FROM creators WHERE handle LIKE 'live_seller_%'`;
    await tx`DELETE FROM users WHERE email LIKE 'live_seller_%@example.test'`;
  });
}
