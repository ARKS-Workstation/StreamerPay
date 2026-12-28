import {
  broadcastState,
  MAYBE_LIVE_HOURS,
  maybeLiveUntil,
  nextBroadcastCheck,
  QUICK_LOOKS,
  type BroadcastFacts,
} from '@sp/domain';
import type postgres from 'postgres';

/**
 * Who is live on YouTube (plan 10.2, 10.6, migration 0056). YouTube sends no word when a stream
 * begins or ends, so `live_status` has two answers for its streamers:
 *
 * - Yes, while a video of theirs is live. `youtube_broadcasts` says which, so that it is looked at
 *   again until it is over. Its ID and its times are all that is kept of a stream that is not about
 *   our games, and they go with its end.
 * - Maybe, for some hours after any notice, and around the time a stream is announced for.
 *
 * What is written about a streamer is written with their channels held (`holdingYouTube`). While a
 * video is followed, what YouTube said of it earlier never replaces what it said later. After its
 * end nothing is left to compare with: a late answer that it is on lasts until the next look.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

const HOUR = 3_600_000;

/** One look without a video may be a slip of YouTube's: this much later comes a second. */
const SECOND_LOOK_MINUTES = 5;

/**
 * Something about this channel's videos changed: its streamer may be live (10.2). In the
 * transaction that stores the notice, so that a notice sent twice counts once.
 */
export async function channelNoticed(
  tx: postgres.TransactionSql,
  { channelId, at }: { channelId: string; at: Date },
): Promise<void> {
  // Held, so that it cannot stop being watched in between; its streamer first (`holdingYouTube`).
  const [channel] = await tx<{ creatorId: string }[]>`
    SELECT s.creator_id AS "creatorId"
    FROM websub_subscriptions s JOIN creators c ON c.id = s.creator_id
    WHERE s.channel_id = ${channelId} AND s.wanted
    FOR KEY SHARE OF c FOR SHARE OF s
  `;
  if (!channel) return;
  const until = new Date(at.getTime() + MAYBE_LIVE_HOURS * HOUR);
  await maybeLive(tx, { creatorId: channel.creatorId, until, at });
}

async function maybeLive(
  tx: postgres.TransactionSql,
  { creatorId, until, at }: { creatorId: string; until: Date; at: Date },
): Promise<void> {
  await tx`
    INSERT INTO live_status AS l (creator_id, platform, is_live, since, maybe_live_until, updated_at)
    VALUES (${creatorId}, 'youtube', false, ${at}, ${until}, ${at})
    ON CONFLICT (creator_id, platform) DO UPDATE
      SET maybe_live_until = greatest(l.maybe_live_until, EXCLUDED.maybe_live_until)
  `;
}

/** What YouTube said of a video at `at`: whether it is on or announced, and for whom that counts. */
export async function followBroadcast(
  tx: postgres.TransactionSql,
  {
    creatorId,
    video,
    at,
  }: { creatorId: string; video: BroadcastFacts & { id: string; channelId: string }; at: Date },
): Promise<void> {
  const state = broadcastState(video, at);
  if (!state) {
    await broadcastOver(tx, { creatorId, videoId: video.id, endedAt: video.endedAt, at });
    return;
  }
  const startedAt = state === 'live' ? (video.startedAt ?? at) : null;
  const [before] = await tx<{ announced: boolean }[]>`
    SELECT started_at IS NULL AS announced FROM youtube_broadcasts
    WHERE platform_video_id = ${video.id}
  `;
  if (before?.announced && startedAt) await looksAgain(tx, { videoId: video.id, at });
  await tx`
    INSERT INTO youtube_broadcasts AS b (platform_video_id, channel_id, started_at, checked_at,
                                         next_check_at)
    VALUES (${video.id}, ${video.channelId}, ${startedAt}, ${at}, ${nextBroadcastCheck(video, at)})
    ON CONFLICT (platform_video_id) DO UPDATE
      SET started_at = CASE WHEN EXCLUDED.started_at IS NOT NULL
                            THEN least(b.started_at, EXCLUDED.started_at) END,
          checked_at = EXCLUDED.checked_at, missed_at = NULL, next_check_at = EXCLUDED.next_check_at
      WHERE b.checked_at <= EXCLUDED.checked_at
  `;
  const until = maybeLiveUntil(video, at);
  if (until) await maybeLive(tx, { creatorId, until, at });
  await writeLiveStatus(tx, { creatorId, endedAt: null, at });
}

/**
 * A stream that was announced has begun. While nobody could see it yet, a link under it said nothing
 * (`recordLinkLook`), so it is looked at again. During the quick looks the next one is near anyway.
 */
const looksAgain = (
  tx: postgres.TransactionSql,
  { videoId, at }: { videoId: string; at: Date },
) => tx`
  UPDATE videos SET links_due_at = least(links_due_at, ${at})
  WHERE platform_video_id = ${videoId} AND links_looks NOT BETWEEN 1 AND ${QUICK_LOOKS}
`;

/**
 * A look at the links under this video at `at` found nothing of ours, and only their playing spoke for
 * it. While it is on, it is left alone from then on (`recordVideo`), or every look again would put it
 * back on record. Nothing is kept of one that is not on.
 */
export async function leaveAlone(
  tx: postgres.TransactionSql,
  { videoId, at }: { videoId: string; at: Date },
): Promise<void> {
  await tx`UPDATE youtube_broadcasts SET left_alone_at = ${at} WHERE platform_video_id = ${videoId}`;
}

/** Since when a video that is on is left alone; null when it is not. */
export async function leftAloneSince(
  tx: postgres.TransactionSql,
  videoId: string,
): Promise<Date | null> {
  const [row] = await tx<{ since: Date | null }[]>`
    SELECT left_alone_at AS since FROM youtube_broadcasts WHERE platform_video_id = ${videoId}
  `;
  return row?.since ?? null;
}

/** A video is not, or no longer, on: nothing more is kept of it here. */
export async function broadcastOver(
  tx: postgres.TransactionSql,
  over: { creatorId: string; videoId: string; endedAt: Date | null; at: Date },
): Promise<void> {
  const [ended] = await tx<{ startedAt: Date | null }[]>`
    DELETE FROM youtube_broadcasts
    WHERE platform_video_id = ${over.videoId} AND checked_at <= ${over.at}
    RETURNING started_at AS "startedAt"
  `;
  if (ended?.startedAt) await writeLiveStatus(tx, over);
  // It took place, and we never saw it on.
  else if (ended && over.endedAt) await looksAgain(tx, over);
}

/** Live since the first of the streams that are on began, on any of their channels. */
export async function writeLiveStatus(
  tx: postgres.TransactionSql,
  { creatorId, endedAt, at }: { creatorId: string; endedAt: Date | null; at: Date },
): Promise<void> {
  const [on] = await tx<{ since: Date | null }[]>`
    SELECT min(b.started_at) AS since
    FROM youtube_broadcasts b JOIN websub_subscriptions s ON s.channel_id = b.channel_id
    WHERE s.creator_id = ${creatorId}
  `;
  if (on?.since) {
    await tx`
      INSERT INTO live_status AS l (creator_id, platform, is_live, since, updated_at)
      VALUES (${creatorId}, 'youtube', true, ${on.since}, ${at})
      ON CONFLICT (creator_id, platform) DO UPDATE
        SET is_live = true, since = EXCLUDED.since,
            updated_at = greatest(l.updated_at, EXCLUDED.updated_at)
    `;
    return;
  }
  await tx`
    UPDATE live_status
    SET is_live = false, since = ${endedAt ?? at}, updated_at = greatest(updated_at, ${at})
    WHERE creator_id = ${creatorId} AND platform = 'youtube' AND is_live
  `;
}

/** A video to look at again. */
export interface DueBroadcast {
  videoId: string;
  channelId: string;
  dueAt: Date;
}

/** The videos to be looked at again by now, the longest due first. */
export async function dueBroadcasts(
  sql: Sql,
  { now, limit }: { now: Date; limit: number },
): Promise<DueBroadcast[]> {
  const due = await sql<DueBroadcast[]>`
    SELECT b.platform_video_id AS "videoId", b.channel_id AS "channelId", b.next_check_at AS "dueAt"
    FROM youtube_broadcasts b
    JOIN websub_subscriptions s ON s.channel_id = b.channel_id AND s.wanted
    JOIN creators c ON c.id = s.creator_id AND c.status <> 'closed'
    WHERE b.next_check_at <= ${now}
    ORDER BY b.next_check_at, b.platform_video_id
    LIMIT ${limit}
  `;
  return [...due];
}

/**
 * YouTube did not show a video we follow, for the first time since it last did: it is looked for
 * once more before it counts as gone, since a streamer who is live must not pass for one who is
 * not. False when that was the second time.
 */
export async function broadcastMissed(
  sql: Sql,
  { videoId, at }: { videoId: string; at: Date },
): Promise<boolean> {
  const again = new Date(at.getTime() + SECOND_LOOK_MINUTES * 60_000);
  const waits = await sql`
    UPDATE youtube_broadcasts SET missed_at = ${at}, next_check_at = ${again}
    WHERE platform_video_id = ${videoId} AND missed_at IS NULL AND checked_at <= ${at}
  `;
  return waits.count > 0;
}
