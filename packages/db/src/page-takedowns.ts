import { shownVideoTitle } from '@sp/domain';
import type postgres from 'postgres';

import { withAudit } from './audit';
import type { FounderChange } from './free-copies';

/**
 * What founders take off a streamer's own page, `/c/<handle>`, after somebody reported it (Creator
 * Terms 24.5): the whole page, its picture, or one video. It stays off, whatever changes on the
 * platform, until a founder puts it back. The streamer's code goes on working in every other link:
 * only a suspension stops a code (plan 6.2).
 */

type Sql = postgres.Sql | postgres.TransactionSql;

export type PagePart = 'page' | 'picture' | 'video';

/**
 * SQL that is true while this part of the page of `creators.id` is down; for a video, the one in
 * `videos.platform_video_id`.
 */
export const pagePartDown = (sql: Sql, part: PagePart) => sql`EXISTS (
  SELECT FROM page_takedowns down
  WHERE down.creator_id = creators.id AND down.part = ${part} AND down.put_back_at IS NULL
    ${part === 'video' ? sql`AND down.platform_video_id = videos.platform_video_id` : sql``}
)`;

export type PageChangeProblem = 'unknown_page' | 'unknown_video' | 'down_already' | 'not_down';

/** Why a founder's change to a page was not made, in words for the console. */
export class PageChangeError extends Error {
  constructor(
    readonly code: PageChangeProblem,
    message: string,
  ) {
    super(message);
    this.name = 'PageChangeError';
  }
}

/** One part of one page; `videoId` for a video, and only then. */
export interface PagePlace {
  handle: string;
  part: PagePart;
  videoId: string | null;
}

const changeOf = (action: string, { handle }: PagePlace, by: FounderChange) => ({
  actor: `founder:${by.founderId}`,
  action: `creator_page.${action}`,
  entity: `creator_page:${handle}`,
  reason: by.reason,
  now: by.now,
});

async function streamerAt(tx: postgres.TransactionSql, handle: string): Promise<string> {
  const [creator] = await tx<{ id: string }[]>`SELECT id FROM creators WHERE handle = ${handle}`;
  if (!creator) throw new PageChangeError('unknown_page', 'No creator has this page.');
  return creator.id;
}

/** What the audit log says was shown, or no longer is. */
const shown = ({ part, videoId }: PagePlace, yes: boolean) => ({
  part,
  ...(videoId === null ? {} : { videoId }),
  shown: yes,
});

/** Takes something off a streamer's page. The streamer reads the reason on their dashboard. */
export async function takeDownPagePart(
  sql: postgres.Sql,
  place: PagePlace,
  by: FounderChange,
): Promise<void> {
  const { handle, part, videoId } = place;
  await withAudit(sql, changeOf('take_down', place, by), async (tx) => {
    const creatorId = await streamerAt(tx, handle);
    if (part === 'video') {
      const [video] = await tx`
        SELECT 1 FROM videos WHERE creator_id = ${creatorId} AND platform_video_id = ${videoId}
      `;
      if (!video) throw new PageChangeError('unknown_video', 'This video is not on the page.');
    }
    const made = await tx`
      INSERT INTO page_takedowns (creator_id, part, platform_video_id, reason, taken_down_by,
                                  taken_down_at)
      VALUES (${creatorId}, ${part}, ${videoId}, ${by.reason}, ${by.founderId}, ${by.now})
      ON CONFLICT (creator_id, part, platform_video_id) WHERE put_back_at IS NULL DO NOTHING
    `;
    if (made.count === 0) {
      throw new PageChangeError('down_already', 'Someone has just taken it down.');
    }
    return { before: shown(place, true), after: shown(place, false), result: undefined };
  });
}

/** Puts it back, for whoever opens the page from now on. */
export async function putBackPagePart(
  sql: postgres.Sql,
  place: PagePlace,
  by: FounderChange,
): Promise<void> {
  const { handle, part, videoId } = place;
  await withAudit(sql, changeOf('put_back', place, by), async (tx) => {
    const creatorId = await streamerAt(tx, handle);
    const back = await tx`
      UPDATE page_takedowns
      SET put_back_by = ${by.founderId}, put_back_at = GREATEST(${by.now}, taken_down_at)
      WHERE creator_id = ${creatorId} AND part = ${part}
        AND platform_video_id IS NOT DISTINCT FROM ${videoId} AND put_back_at IS NULL
    `;
    if (back.count === 0) throw new PageChangeError('not_down', 'Someone has just put it back.');
    return { before: shown(place, false), after: shown(place, true), result: undefined };
  });
}

/** Something that is off a streamer's page now. */
export interface PageTakedown {
  part: PagePart;
  videoId: string | null;
  /** The video's title and when it was published, as long as we have the video. */
  title: string | null;
  publishedAt: Date | null;
  reason: string;
  at: Date;
}

/** What is off this streamer's page now, the latest first. */
export async function takenOffPage(sql: Sql, creatorId: string): Promise<PageTakedown[]> {
  const rows = await sql<PageTakedown[]>`
    SELECT d.part, d.platform_video_id AS "videoId", v.title, v.published_at AS "publishedAt",
           d.reason, d.taken_down_at AS at
    FROM page_takedowns d
    LEFT JOIN videos v
      ON v.creator_id = d.creator_id AND v.platform_video_id = d.platform_video_id
    WHERE d.creator_id = ${creatorId} AND d.put_back_at IS NULL
    ORDER BY d.taken_down_at DESC, d.id DESC
  `;
  return rows.map((row) => ({ ...row, title: shownVideoTitle(row.title) }));
}

/** One thing that is off somebody's page now, for the console's list. */
export interface ListedTakedown extends Pick<PageTakedown, 'part' | 'videoId' | 'reason' | 'at'> {
  handle: string;
  /** The founder who took it down; null once their account is gone. */
  by: string | null;
}

/** Everything that is off streamers' pages now, the latest first, `limit` at most. */
export async function listTakedowns(sql: Sql, limit: number): Promise<ListedTakedown[]> {
  const rows = await sql<ListedTakedown[]>`
    SELECT c.handle, d.part, d.platform_video_id AS "videoId", d.reason, d.taken_down_at AS at,
           u.email AS by
    FROM page_takedowns d
    JOIN creators c ON c.id = d.creator_id
    LEFT JOIN users u ON u.id = d.taken_down_by AND u.deleted_at IS NULL
    WHERE d.put_back_at IS NULL
    ORDER BY d.taken_down_at DESC, d.id DESC
    LIMIT ${limit}
  `;
  return [...rows];
}
