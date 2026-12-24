import { matchVideo, type VideoSignal, type VideoWords } from '@sp/domain';
import type postgres from 'postgres';

import { jsonbSafe } from './provider-events';

/**
 * The videos about our games on our streamers' YouTube channels (plan 10.2, 10.6). What YouTube
 * says of a video when it is looked up decides. One that names a game of ours, or that its streamer
 * registered, gets a row; any other loses the row it had, and leaves nothing behind.
 *
 * Two look-ups of one video may be written in either order, so a row keeps the time of its own
 * (`refreshed_at`), and an earlier one changes nothing. Whatever is written about a channel is
 * written with its subscription held, and never after `forgetYouTubeChannel`.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** The job that looks up the videos of a stored notice; `{ eventId }` is its payload. */
export const YOUTUBE_NOTICE_JOB = 'youtube-notice';

/**
 * Its retry policy, shared by the api, which queues it, and the worker. Two hours in all; what an
 * outage longer than that makes us miss, the daily poll finds.
 */
export const YOUTUBE_NOTICE_POLICY = {
  retryLimit: 10,
  retryDelaySeconds: 10,
  retryDelayMaxSeconds: 1800,
  expireInSeconds: 300,
} as const;

/** What YouTube says of a video. */
export interface VideoFacts extends VideoWords {
  id: string;
  channelId: string;
  publishedAt: Date | null;
  /** Null for a stream that is not over. */
  durationSeconds: number | null;
}

/** Why a video counts as ours, the game that points at, and since when. */
interface Reason {
  by: VideoSignal | 'registered';
  game: string | null;
  at: string;
}

/** `videos.evidence` */
interface VideoEvidence {
  seen?: Reason[];
}

/** What a video's own words say holds for as long as they do; any other reason stays. */
const fromWords = ({ by }: Reason): boolean =>
  by === 'title' || by === 'description' || by === 'tags';

/**
 * Runs `body` with the channel held for the transaction, so that nothing is written about it once
 * it is no longer watched. Null when it is not.
 */
async function holding<T>(
  sql: postgres.Sql,
  channelId: string,
  body: (tx: postgres.TransactionSql, creatorId: string) => Promise<T>,
): Promise<T | null> {
  return sql.begin(async (tx) => {
    const [held] = await tx<{ creatorId: string }[]>`
      SELECT s.creator_id AS "creatorId"
      FROM websub_subscriptions s JOIN creators c ON c.id = s.creator_id AND c.status <> 'closed'
      WHERE s.channel_id = ${channelId} AND s.wanted
      FOR NO KEY UPDATE OF s
    `;
    return held ? body(tx, held.creatorId) : null;
  }) as Promise<T | null>;
}

/** Which of these videos of a channel are on record as ours; null when we do not watch it. */
export async function videosOnRecord(
  sql: Sql,
  { channelId, videoIds }: { channelId: string; videoIds: readonly string[] },
): Promise<string[] | null> {
  const [row] = await sql<{ known: string[] }[]>`
    SELECT ARRAY(
      SELECT v.platform_video_id FROM videos v
      WHERE v.platform_channel_id = s.channel_id
        AND v.platform_video_id = ANY (${[...videoIds]}::text[])
    ) AS known
    FROM websub_subscriptions s JOIN creators c ON c.id = s.creator_id AND c.status <> 'closed'
    WHERE s.channel_id = ${channelId} AND s.wanted
  `;
  return row?.known ?? null;
}

/**
 * Puts down what YouTube said of a video at `at`. Null when we do not watch its channel.
 */
export function recordVideo(
  sql: postgres.Sql,
  video: VideoFacts,
  at: Date,
): Promise<'ours' | 'other' | null> {
  return holding(sql, video.channelId, (tx, creatorId) => write(tx, { creatorId, video, at }));
}

/**
 * The streamer says that this video of theirs is about one of our games, whatever its words are
 * (plan 10.2), and which one, if they do. False, and nothing is written, when it is not on a channel
 * of theirs that we watch.
 */
export async function registerVideo(
  sql: postgres.Sql,
  registered: { creatorId: string; video: VideoFacts; game: string | null; at: Date },
): Promise<boolean> {
  const { video, at, game } = registered;
  const written = await holding(sql, video.channelId, async (tx, creatorId) =>
    creatorId === registered.creatorId
      ? write(tx, { creatorId, video, at, registered: { by: 'registered', game } })
      : null,
  );
  return written !== null;
}

async function write(
  tx: postgres.TransactionSql,
  given: {
    creatorId: string;
    video: VideoFacts;
    at: Date;
    registered?: Pick<Reason, 'by' | 'game'>;
  },
): Promise<'ours' | 'other'> {
  const { creatorId, video, at, registered } = given;
  const [row] = await tx<{ game: string | null; evidence: VideoEvidence; at: Date }[]>`
    SELECT g.slug AS game, v.evidence, v.refreshed_at AS at
    FROM videos v LEFT JOIN games g ON g.id = v.game_id
    WHERE v.platform_video_id = ${video.id}
    FOR UPDATE OF v
  `;
  if (row && row.at > at && !registered) return 'ours';

  const games = await tx<{ slug: string; streamNames: string[] }[]>`
    SELECT slug, stream_names AS "streamNames" FROM games ORDER BY slug
  `;
  const match = matchVideo(video, games);
  const known = row?.evidence.seen ?? [];
  /** With the time it was first seen, if it has been. */
  const since = ({ by, game }: Pick<Reason, 'by' | 'game'>): Reason => ({
    ...{ by, game },
    at: known.find((one) => one.by === by && one.game === game)?.at ?? at.toISOString(),
  });
  const others = known.filter((one) => !fromWords(one) && one.by !== registered?.by);
  const seen = [...others, ...(registered ? [registered] : []), ...(match?.reasons ?? [])].map(
    since,
  );
  if (seen.length === 0) {
    if (row) await tx`DELETE FROM videos WHERE platform_video_id = ${video.id}`;
    return 'other';
  }

  // Its words say best which game it is. What only its streamer said may leave that open.
  const said = seen.find((one) => one.game !== null)?.game;
  const game = match?.game ?? said ?? row?.game ?? null;
  await tx`
    INSERT INTO videos (creator_id, platform, platform_channel_id, platform_video_id, game_id, title,
                        published_at, duration_seconds, evidence, refreshed_at)
    VALUES (${creatorId}, 'youtube', ${video.channelId}, ${video.id},
            (SELECT id FROM games WHERE slug = ${game}), ${jsonbSafe(video.title) as string},
            ${video.publishedAt}, ${video.durationSeconds},
            ${tx.json({ ...row?.evidence, seen } as postgres.JSONValue)}, ${at})
    ON CONFLICT (platform, platform_video_id) DO UPDATE
      SET creator_id = EXCLUDED.creator_id, game_id = EXCLUDED.game_id, title = EXCLUDED.title,
          published_at = EXCLUDED.published_at, duration_seconds = EXCLUDED.duration_seconds,
          evidence = EXCLUDED.evidence, refreshed_at = EXCLUDED.refreshed_at
  `;
  return 'ours';
}

/** YouTube no longer shows a video, as of `at`: its row goes. False when there was none to go. */
export async function videoGone(
  sql: Sql,
  { channelId, videoId, at }: { channelId: string; videoId: string; at: Date },
): Promise<boolean> {
  const deleted = await sql`
    DELETE FROM videos
    WHERE platform_channel_id = ${channelId} AND platform_video_id = ${videoId}
      AND refreshed_at <= ${at}
  `;
  return deleted.count > 0;
}
