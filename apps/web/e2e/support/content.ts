import type postgres from 'postgres';

type Sql = postgres.Sql | postgres.TransactionSql;

/** A stream or a video of a creator's, as the worker keeps it (plan 10). */
export interface Content {
  /** Its ID at Twitch or YouTube. */
  id: string;
  title: string | null;
  /** Its link, for the last hour; a video's description is looked at again in an hour. */
  link: 'unknown' | 'ok' | 'missing' | 'fixed';
  /** When it began or came out: so many hours ago, or at this time. */
  hoursAgo?: number;
  at?: Date;
  /** The game it is about, by its slug; null when it does not say which. */
  game?: string | null;
}

const when = ({ at, hoursAgo }: Content, usual: number): Date =>
  at ?? new Date(Date.now() - (hoursAgo ?? usual) * 3_600_000);

/** The YouTube channel that `addVideo` puts a creator's videos on. */
export const channelOf = (creatorId: string): string =>
  `UC${creatorId.replaceAll('-', '').slice(0, 22)}`;

/** That channel becomes one they have proved, and we watch it. */
export async function connectYouTube(sql: Sql, creatorId: string): Promise<string> {
  const channelId = channelOf(creatorId);
  await sql`
    INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, verified_via)
    VALUES (${creatorId}, 'youtube', ${channelId}, 'Maya', 'description_code')
    ON CONFLICT DO NOTHING
  `;
  await sql`
    INSERT INTO websub_subscriptions (creator_id, channel_id) VALUES (${creatorId}, ${channelId})
    ON CONFLICT DO NOTHING
  `;
  return channelId;
}

/** A video about the horror game, unless it is said otherwise. */
export async function addVideo(
  sql: Sql,
  {
    creatorId,
    looking = false,
    short = false,
    ...video
  }: Content & { creatorId: string; looking?: boolean; short?: boolean },
): Promise<void> {
  const { id, title, link, game = 'horror' } = video;
  await sql`
    INSERT INTO videos (creator_id, platform, platform_channel_id, platform_video_id, game_id,
                        title, published_at, evidence, link_status, link_status_at, is_short,
                        links_due_at)
    VALUES (${creatorId}, 'youtube', ${channelOf(creatorId)}, ${id},
            (SELECT id FROM games WHERE slug = ${game}), ${title}, ${when(video, 3)},
            ${sql.json({ seen: [{ by: 'title', game, at: new Date().toISOString() }] })},
            ${link}, now() - interval '1 hour', ${short},
            now() + make_interval(hours => ${looking ? -1 : 1}))
    ON CONFLICT DO NOTHING
  `;
}

/** A stream of an hour, or one that is still on, in the game's category. */
export async function addStream(
  sql: Sql,
  { creatorId, live = false, ...stream }: Content & { creatorId: string; live?: boolean },
): Promise<void> {
  const { id, title, link, game = 'horror' } = stream;
  const began = when(stream, 4);
  await sql`
    INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id, game_id,
                         title, started_at, ended_at, evidence, link_status, link_status_at)
    VALUES (${creatorId}, 'twitch', ${id}, ${id}, (SELECT id FROM games WHERE slug = ${game}),
            ${title}, ${began}, ${live ? null : new Date(began.getTime() + 3_600_000)},
            ${sql.json({ seen: [{ by: 'category', game, at: began.toISOString() }] })},
            ${link}, now() - interval '1 hour')
    ON CONFLICT DO NOTHING
  `;
}
