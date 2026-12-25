import type postgres from 'postgres';

type Sql = postgres.Sql | postgres.TransactionSql;

/** A stream or a video of a creator's about the horror game, as the worker keeps it (plan 10). */
export interface Content {
  /** Its ID at Twitch or YouTube. */
  id: string;
  title: string;
  /** Its link, for the last hour; a video's description is looked at again in an hour. */
  link: 'unknown' | 'ok' | 'missing' | 'fixed';
  /** When it began or came out. */
  hoursAgo?: number;
}

/** A video that names the game in its title. */
export async function addVideo(
  sql: Sql,
  { creatorId, id, title, link, hoursAgo = 3 }: Content & { creatorId: string },
): Promise<void> {
  await sql`
    INSERT INTO videos (creator_id, platform, platform_channel_id, platform_video_id, game_id,
                        title, published_at, evidence, link_status, link_status_at, links_due_at)
    SELECT ${creatorId}, 'youtube', ${`UC${creatorId.replaceAll('-', '').slice(0, 22)}`}, ${id}, id,
           ${title}, now() - make_interval(hours => ${hoursAgo}),
           ${sql.json({ seen: [{ by: 'title', game: 'horror', at: new Date().toISOString() }] })},
           ${link}, now() - interval '1 hour', now() + interval '1 hour'
    FROM games WHERE slug = 'horror'
    ON CONFLICT DO NOTHING
  `;
}

/** A stream of an hour, in the game's category. */
export async function addStream(
  sql: Sql,
  { creatorId, id, title, link, hoursAgo = 4 }: Content & { creatorId: string },
): Promise<void> {
  const began = new Date(Date.now() - hoursAgo * 3_600_000);
  await sql`
    INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id, game_id,
                         title, started_at, ended_at, evidence, link_status, link_status_at)
    SELECT ${creatorId}, 'twitch', ${id}, ${id}, id, ${title}, ${began},
           ${new Date(began.getTime() + 3_600_000)},
           ${sql.json({ seen: [{ by: 'category', game: 'horror', at: began.toISOString() }] })},
           ${link}, now() - interval '1 hour'
    FROM games WHERE slug = 'horror'
    ON CONFLICT DO NOTHING
  `;
}
