import { linkHealth, type LinkHealth, type LinkStatus } from '@sp/domain';
import type postgres from 'postgres';

import { contentSales } from './content-sales';

/**
 * A streamer's streams and videos with one of our games, as their dashboard lists them (plan 9.4).
 * There are no others: of the rest nothing is kept (10.6).
 */

/** A stream or a video. */
export interface ContentItem {
  platform: 'twitch' | 'youtube';
  /** Its ID there, which is also the tag of its own link (9.3). */
  id: string;
  /** As its platform gives it: nobody has checked what is in it. */
  title: string | null;
  /** The game it is about; null when it does not say which. */
  game: { slug: string; title: string } | null;
  /** When the stream began or the video came out; null while YouTube does not say. */
  at: Date | null;
  /** It is on now. */
  live: boolean;
  link: LinkHealth;
  /** How many of their sales came from it (`contentSales`). */
  sales: number;
}

export interface ContentPage {
  items: ContentItem[];
  /** There are older ones. */
  more: boolean;
}

/** `limit` of them after the first `skip`: what is on now, and then the newest first. */
export async function creatorContent(
  sql: postgres.Sql,
  given: { creatorId: string; now: Date; skip?: number; limit: number },
): Promise<ContentPage> {
  const { creatorId, now, skip = 0, limit } = given;
  const rows = await sql<
    (Omit<ContentItem, 'link'> & { status: LinkStatus; isShort: boolean; looking: boolean })[]
  >`
    WITH ${contentSales(sql, creatorId)}
    SELECT c.platform, c.id, c.title, c.at, c.live, c.status, c.short AS "isShort", c.looking,
           (SELECT count(*)::int FROM content_sales s WHERE s.content_id = c.id) AS sales,
           CASE WHEN g.id IS NOT NULL
                THEN jsonb_build_object('slug', g.slug, 'title', g.title) END AS game
    FROM (
      SELECT platform, platform_stream_id AS id, title, game_id, started_at AS at,
             ended_at IS NULL AS live, link_status AS status, false AS short, false AS looking
      FROM streams WHERE creator_id = ${creatorId}
      UNION ALL
      SELECT v.platform, v.platform_video_id, v.title, v.game_id, v.published_at,
             b.started_at IS NOT NULL, v.link_status, v.is_short, v.links_due_at <= ${now}
      FROM videos v LEFT JOIN youtube_broadcasts b ON b.platform_video_id = v.platform_video_id
      WHERE v.creator_id = ${creatorId}
    ) c LEFT JOIN games g ON g.id = c.game_id
    ORDER BY c.live DESC, c.at DESC NULLS LAST, c.id DESC
    LIMIT ${limit + 1} OFFSET ${skip}
  `;
  const items = rows.slice(0, limit).map(({ status, isShort, looking, ...item }) => ({
    ...item,
    link: linkHealth({ status, isShort, looking }),
  }));
  return { items, more: rows.length > limit };
}

/** Whether this is a video of theirs that we list. */
export async function listsVideo(
  sql: postgres.Sql,
  { creatorId, videoId }: { creatorId: string; videoId: string },
): Promise<boolean> {
  const [row] = await sql`
    SELECT 1 FROM videos WHERE creator_id = ${creatorId} AND platform_video_id = ${videoId}
  `;
  return row !== undefined;
}
