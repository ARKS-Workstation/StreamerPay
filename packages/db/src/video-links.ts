import {
  afterLook,
  isStillMissing,
  type LinkedStreamer,
  type LinkLook,
  type VideoLinks,
} from '@sp/domain';
import type postgres from 'postgres';

import { recordActivation } from './creator-activation';
import type { OnMissing } from './missing-links';
import { cancelQueuedNudge } from './nudges';
import { isDoubtful } from './videos';
import { leaveAlone } from './youtube-live';

/**
 * Whether the links under our videos sell for their streamers (plan 10.2, 10.4, 10.5, migration
 * 0058). `videos.link_status` has the answer: `ok` or `fixed` when one does, `missing` when none
 * does, `unknown` until that is known, and always for a Short (`is_short`), which has
 * `code_in_text` instead. Of the links themselves nothing is stored.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** A video whose description is to be looked at. */
export interface DueLinkCheck {
  videoId: string;
  channelId: string;
  /** For whom a link under it is to sell. */
  streamer: LinkedStreamer;
}

/**
 * The videos on channels we watch whose descriptions are due by now, the longest due first. The
 * streamers take turns, so that whoever has edited all of their old videos at once keeps nobody
 * else's new one waiting.
 */
export async function dueLinkChecks(
  sql: Sql,
  { now, limit }: { now: Date; limit: number },
): Promise<DueLinkCheck[]> {
  const due = await sql<{ videoId: string; channelId: string; handle: string; codes: string[] }[]>`
    SELECT v.platform_video_id AS "videoId", v.platform_channel_id AS "channelId", c.handle,
           ARRAY(SELECT code FROM creator_codes WHERE creator_id = c.id ORDER BY code) AS codes
    FROM videos v
    JOIN websub_subscriptions s ON s.channel_id = v.platform_channel_id AND s.wanted
    JOIN creators c ON c.id = s.creator_id AND c.status <> 'closed'
    WHERE v.links_due_at <= ${now}
    ORDER BY row_number() OVER (PARTITION BY c.id ORDER BY v.links_due_at, v.id),
             v.links_due_at, v.id
    LIMIT ${limit}
  `;
  return due.map(({ videoId, channelId, codes, handle }) => ({
    videoId,
    channelId,
    streamer: { codes, handle },
  }));
}

/**
 * Puts down what a look at a video's description found, as YouTube gave it at `at`, and gives what
 * is known of its links now. A video of ours with a link that sells for its streamer makes them
 * active (10.3), unless it is a stream that is only announced, which nobody has seen. One that is
 * there again ends the nudge that waits for them; `onMissing` hears of one that is still missing
 * after the quick looks (10.4), unless the video is older than the streamer's account, and so than
 * their link. A video that only their playing speaks for, and that has no link or code of theirs,
 * goes: it may be about any game, and of those we keep nothing (10.6). Null, with nothing written,
 * when a later edit made it due again, when another look was quicker, or when the video is gone.
 */
export function recordLinkLook(
  sql: postgres.Sql,
  { videoId, look, at }: { videoId: string; look: LinkLook; at: Date },
  onMissing?: OnMissing,
): Promise<VideoLinks | null> {
  return sql.begin(async (tx) => {
    const [video] = await tx<
      (VideoLinks & {
        creatorId: string;
        contentId: string;
        older: boolean;
        announced: boolean;
      })[]
    >`
      SELECT v.creator_id AS "creatorId", v.id AS "contentId", v.is_short AS "isShort",
             v.link_status AS status, v.code_in_text AS "codeInText", v.links_looks AS looks,
             COALESCE(v.published_at < c.created_at, false) AS older, EXISTS (
               SELECT FROM youtube_broadcasts b
               WHERE b.platform_video_id = v.platform_video_id AND b.started_at IS NULL
             ) AS announced
      FROM videos v JOIN creators c ON c.id = v.creator_id
      WHERE v.platform_video_id = ${videoId} AND v.links_due_at <= ${at}
      FOR NO KEY UPDATE OF c FOR UPDATE OF v
    `;
    if (!video) return null;
    const { creatorId, contentId, older, announced, ...known } = video;
    const { dueAt, ...after } = afterLook(known, look, at);
    const [written] = await tx<{ since: Date | null }[]>`
      UPDATE videos
      SET is_short = ${after.isShort}, link_status = ${after.status},
          link_status_at = CASE WHEN link_status = ${after.status} THEN link_status_at ELSE ${at} END,
          code_in_text = ${after.codeInText}, links_looks = ${after.looks}, links_due_at = ${dueAt}
      WHERE id = ${contentId}
      RETURNING link_status_at AS since
    `;
    if (after.status === 'missing' || (after.isShort && !after.codeInText)) {
      const doubtful = await tx`DELETE FROM videos WHERE id = ${contentId} AND ${isDoubtful(tx)}`;
      if (doubtful.count > 0) {
        await leaveAlone(tx, { videoId, at });
        return after;
      }
    }
    if (look.found === 'link' && !announced) {
      await recordActivation(tx, { creatorId, at, source: 'link_check' });
    }
    if (after.status === 'fixed' && known.status !== 'fixed') {
      await cancelQueuedNudge(tx, creatorId, at);
    }
    // Not of a video that YouTube did not show: it may be gone.
    const settled = isStillMissing(after) && !isStillMissing(known);
    if (settled && look.found !== 'nothing' && !older) {
      await onMissing?.(tx, { creatorId, contentId, since: written?.since ?? at, now: at });
    }
    return after;
  });
}
