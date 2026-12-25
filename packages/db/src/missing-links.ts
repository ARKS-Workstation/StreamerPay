import { offerText, QUICK_LOOKS } from '@sp/domain';
import type postgres from 'postgres';

import { PLAYED } from './creator-activation';
import { freeCopies, textKitFor, type StoreGame } from './games';
import { cancelQueuedNudge, MAY_HAVE_ARRIVED } from './nudges';

/**
 * The links that are missing (plan 10.4): a stream of ours that ended and nobody has come through
 * its streamer's link since it began, or a video of ours without a link that sells for them. Each
 * has a card on their dashboard, with the text that puts it right, for as long as a nudge about it
 * would last. An email has the same text once, if the message gate lets it (11.4); else their next
 * recap has it (`linksForRecap`). A match that may be wrong has none of these (step 6): it takes
 * the category or the streamer's code for a stream (10.3), and for a video a title that names the
 * game, or its streamer's word.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

const DAY = 86_400_000;

/** A card is up for this long, unless its link is fixed sooner. */
const CARD_DAYS = 14;

/** What says for sure that a video is about our game. A description or a tag may only mention it. */
const NAMED = ['title', 'registered'];

/** The email about a missing link, by `messages.template_id`. */
export const LINK_FIX_TEMPLATE_ID = 'nudge.missing_link';

/** Its key names the stream or the video: each has one at most. */
const EMAIL_KEY = 'missing_link:';
export const linkEmailKey = (contentId: string): string => `${EMAIL_KEY}${contentId}`;
/** Which stream or video an email with this key is about; null for any other email. */
export const contentOfLinkEmail = (key: string): string | null =>
  key.startsWith(EMAIL_KEY) ? key.slice(EMAIL_KEY.length) : null;

/** A stream or a video whose link is missing. */
export interface MissingLink {
  /** Our own ID of it. */
  contentId: string;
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
  /** What puts it right: the code, the disclosure, and the link that says which of them it is. */
  text: string;
}

export interface MissingLinks {
  /** The newest first. Of the streams only the last one: what puts it right does so for all. */
  missing: MissingLink[];
  /** The IDs of those that were put right within the last day. */
  fixed: string[];
}

export interface MissingLinksOf {
  creatorId: string;
  now: Date;
  limit: number;
  /** Our own address, for the link to paste. */
  origin: string;
}

/** The missing links of a streamer; none for one who is suspended or has closed their account. */
async function findMissing(
  sql: Sql,
  { creatorId, now, limit, origin }: MissingLinksOf,
  which: { contentId?: string; forRecap?: boolean } = {},
): Promise<MissingLink[]> {
  const { contentId = null, forRecap = false } = which;
  const since = new Date(now.getTime() - CARD_DAYS * DAY);
  const found = await sql<
    (Omit<MissingLink, 'text'> & Pick<StoreGame, 'status'> & { gameTitle: string; code: string })[]
  >`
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
      SELECT id AS content_id, platform, platform_stream_id AS id, title, game_id,
             started_at AS at, false AS checking, true AS settled, link_status_at
      FROM stream WHERE link_status = 'missing'
      UNION ALL
      SELECT v.id, v.platform, v.platform_video_id, v.title, v.game_id,
             COALESCE(v.published_at, v.link_status_at), v.links_due_at <= ${now},
             v.links_looks > ${QUICK_LOOKS}, v.link_status_at
      FROM videos v
      WHERE v.creator_id = ${creatorId} AND v.link_status = 'missing' AND EXISTS (
        SELECT FROM jsonb_array_elements(v.evidence->'seen') AS reason
        WHERE reason->>'by' = ANY (${NAMED})
      )
    )
    SELECT f.content_id AS "contentId", f.platform, f.id, f.title, f.at, f.checking,
           g.slug AS game, g.title AS "gameTitle", g.status, own.code
    FROM found f
    -- What is no longer in the store has nothing to sell.
    JOIN games g ON g.id = f.game_id AND g.status <> 'retired'
    JOIN creators c ON c.id = ${creatorId} AND c.status IN ('active', 'paused')
    JOIN creator_codes own ON own.creator_id = c.id AND own.is_primary
    WHERE f.link_status_at > ${since}
      AND (${contentId}::uuid IS NULL OR f.content_id = ${contentId}::uuid)
      AND (NOT ${forRecap}::boolean OR f.settled AND NOT EXISTS (
        SELECT FROM messages m WHERE m.idempotency_key = ${EMAIL_KEY}::text || f.content_id
          AND (m.cancelled_at IS NULL OR m.cancel_reason = ANY (${MAY_HAVE_ARRIVED}::text[]))
      ))
    ORDER BY f.at DESC, f.id LIMIT ${limit}
  `;
  if (found.length === 0) return [];
  const free = await freeCopies(sql, creatorId);
  return found.map(({ gameTitle, status, code, ...link }) => {
    const kit = textKitFor({ slug: link.game, title: gameTitle, status }, { code, free, origin });
    return { ...link, text: offerText(kit, link.id) };
  });
}

/** What the dashboard says of missing links: a card each, and which of them were put right. */
export async function missingLinks(sql: Sql, of: MissingLinksOf): Promise<MissingLinks> {
  const lately = new Date(of.now.getTime() - DAY);
  const [missing, fixed] = await Promise.all([
    findMissing(sql, of),
    sql<{ id: string }[]>`
      SELECT platform_stream_id AS id FROM streams
      WHERE creator_id = ${of.creatorId} AND link_status = 'fixed' AND link_status_at > ${lately}
      UNION ALL
      SELECT platform_video_id FROM videos
      WHERE creator_id = ${of.creatorId} AND link_status = 'fixed' AND link_status_at > ${lately}
    `,
  ]);
  return { missing, fixed: fixed.map(({ id }) => id) };
}

/** The missing link of this stream or video, if it has a card; else null. */
export async function missingLink(
  sql: Sql,
  { contentId, ...of }: Omit<MissingLinksOf, 'limit'> & { contentId: string },
): Promise<MissingLink | null> {
  const [link] = await findMissing(sql, { ...of, limit: 1 }, { contentId });
  return link ?? null;
}

/**
 * The missing links whose text goes into their streamer's next recap (10.4 step 4, M4.6): no email
 * has it, or will. Not a video's before the quick looks at it are over, which decide on the email.
 */
export const linksForRecap = (sql: Sql, of: MissingLinksOf): Promise<MissingLink[]> =>
  findMissing(sql, of, { forRecap: true });

/** A link that is missing, as a look has just found. */
export interface FoundMissing {
  creatorId: string;
  /** Our own ID of the stream or the video. */
  contentId: string;
  since: Date;
  now: Date;
}

/** What follows from it in the same transaction: the worker offers the streamer an email (10.4). */
export type OnMissing = (tx: postgres.TransactionSql, found: FoundMissing) => Promise<void>;

/**
 * Puts down that a streamer's link was in use at `at`: a viewer came through it, or their own chat
 * bot gave it (9.8). So it is missing on none of their streams, and a nudge that waits for them has
 * no point any more. For whoever writes a visit or a verified command down, in the same
 * transaction. It takes the streamer first, as a sign-in does, and only when there is a stream to
 * put right.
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
  await cancelQueuedNudge(tx, creatorId, at);
}
