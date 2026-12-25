import type postgres from 'postgres';

import { PLAYED } from './creator-activation';

/**
 * The links that are missing (plan 10.4): a stream of ours that ended and nobody has come through
 * its streamer's link since it began, or a video of ours without a link that sells for them. Each
 * has a card on their dashboard, with the text that puts it right, for as long as a nudge about it
 * would last. A match that may be wrong has none (step 6): it takes the category or the streamer's
 * code for a stream (10.3), and for a video a title that names the game, or its streamer's word.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

const DAY = 86_400_000;

/** A card is up for this long, unless its link is fixed sooner. */
const CARD_DAYS = 14;

/** What says for sure that a video is about our game. A description or a tag may only mention it. */
const NAMED = ['title', 'registered'];

/** A stream or a video whose link is missing. */
export interface MissingLink {
  platform: 'twitch' | 'youtube';
  /** Its ID there, which tags the link to paste (9.3). */
  id: string;
  title: string | null;
  /** The slug of the game it is about. */
  game: string;
  /** When the stream began, or the video came out. */
  at: Date;
  /** Its description is due to be looked at again. */
  checking: boolean;
}

export interface MissingLinks {
  /** The newest first. Of the streams only the last one: what puts it right does so for all. */
  missing: MissingLink[];
  /** The IDs of those that were put right within the last day. */
  fixed: string[];
}

/** The missing links of a streamer; none for one who is suspended or has closed their account. */
export async function missingLinks(
  sql: Sql,
  { creatorId, now, limit }: { creatorId: string; now: Date; limit: number },
): Promise<MissingLinks> {
  const since = new Date(now.getTime() - CARD_DAYS * DAY);
  const [missing, fixed] = await Promise.all([
    sql<MissingLink[]>`
      WITH stream AS (
        -- The last one that says anything of the link: a later one that worked speaks for them all.
        SELECT s.* FROM streams s
        WHERE s.creator_id = ${creatorId} AND (
          s.link_status IN ('ok', 'fixed')
          OR s.link_status = 'missing' AND s.game_id IS NOT NULL AND EXISTS (
            SELECT FROM jsonb_array_elements(s.evidence->'seen') AS reason
            WHERE reason->>'by' = ANY (${PLAYED}) AND (reason->>'at')::timestamptz <= s.ended_at
          )
        )
        ORDER BY s.started_at DESC LIMIT 1
      ), found AS (
        SELECT platform, platform_stream_id AS id, title, game_id, started_at AS at,
               false AS checking, link_status_at
        FROM stream WHERE link_status = 'missing'
        UNION ALL
        SELECT v.platform, v.platform_video_id, v.title, v.game_id,
               COALESCE(v.published_at, v.link_status_at), v.links_due_at <= ${now},
               v.link_status_at
        FROM videos v
        WHERE v.creator_id = ${creatorId} AND v.link_status = 'missing' AND EXISTS (
          SELECT FROM jsonb_array_elements(v.evidence->'seen') AS reason
          WHERE reason->>'by' = ANY (${NAMED})
        )
      )
      SELECT f.platform, f.id, f.title, g.slug AS game, f.at, f.checking
      FROM found f JOIN games g ON g.id = f.game_id
      WHERE f.link_status_at > ${since} AND EXISTS (
        SELECT FROM creators WHERE id = ${creatorId} AND status IN ('active', 'paused')
      )
      ORDER BY f.at DESC, f.id LIMIT ${limit}
    `,
    sql<{ id: string }[]>`
      SELECT platform_stream_id AS id FROM streams
      WHERE creator_id = ${creatorId} AND link_status = 'fixed'
        AND link_status_at > ${new Date(now.getTime() - DAY)}
      UNION ALL
      SELECT platform_video_id FROM videos
      WHERE creator_id = ${creatorId} AND link_status = 'fixed'
        AND link_status_at > ${new Date(now.getTime() - DAY)}
    `,
  ]);
  return { missing: [...missing], fixed: fixed.map(({ id }) => id) };
}

/**
 * Puts down that a streamer's link was in use at `at`: a viewer came through it, or their own chat
 * bot gave it (9.8). So it is missing on none of their streams. For whoever writes a visit or a
 * verified command down, in the same transaction. It takes the streamer first, as a sign-in does,
 * and only when there is a stream to put right.
 */
export async function linkWorked(
  tx: postgres.TransactionSql,
  { creatorId, at }: { creatorId: string; at: Date },
): Promise<void> {
  const wrong = await tx`
    SELECT FROM creators c
    WHERE c.id = ${creatorId} AND EXISTS (
      SELECT FROM streams s WHERE s.creator_id = c.id AND s.link_status = 'missing'
    )
    FOR NO KEY UPDATE
  `;
  if (wrong.count === 0) return;
  await tx`
    UPDATE streams SET link_status = 'fixed', link_status_at = ${at}
    WHERE creator_id = ${creatorId} AND link_status = 'missing'
  `;
}
