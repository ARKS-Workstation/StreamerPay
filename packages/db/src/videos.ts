import { matchVideo, type BroadcastFacts, type VideoSignal, type VideoWords } from '@sp/domain';
import type postgres from 'postgres';

import { playedBefore } from './played-on-stream';
import { jsonbSafe } from './provider-events';
import { holdingYouTube } from './websub';
import { broadcastOver, followBroadcast, leftAloneSince } from './youtube-live';

/**
 * The videos about our games on our streamers' YouTube channels (plan 10.2, 10.6). What YouTube
 * says of a video when it is looked up decides. A public one that names a game of ours, that its
 * streamer registered, or that came out within 14 days of them playing one on their creator copy,
 * gets a row; any other loses the row it had, and leaves nothing behind once it is not live
 * (`followBroadcast`). One that only their playing speaks for may be about anything, so it stays
 * only if the first look at its links finds one of theirs (`recordLinkLook`). While it is live it is
 * looked up every few minutes, and left alone after that look until there is something new.
 *
 * Two look-ups of one video may be written in either order, so a row keeps the time of its own
 * (`refreshed_at`), and an earlier one changes nothing. Whatever is written about a channel is
 * written with its streamer's channels held, and never after `forgetYouTubeChannel`.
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
export interface VideoFacts extends VideoWords, BroadcastFacts {
  id: string;
  channelId: string;
  /** False when it is unlisted: its streamer does not show it to everyone, so neither do we. */
  isPublic: boolean;
  publishedAt: Date | null;
  /** Null for a stream that is not over. */
  durationSeconds: number | null;
}

/** Why a video counts as ours, the game that points at, and since when. */
interface Reason {
  by: VideoSignal | 'registered' | 'played';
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
 * SQL that is true for a video (a row of `videos`, under that name) that may be about any game: all
 * that says it is about one of ours is that its streamer had played that one, and no link or code of
 * theirs is under it.
 */
export const isDoubtful = (sql: Sql) => sql`(
  videos.link_status NOT IN ('ok', 'fixed') AND videos.code_in_text IS NOT TRUE
  AND (
    SELECT bool_and(reason->>'by' = 'played')
    FROM jsonb_array_elements(videos.evidence->'seen') AS reason
  ) IS TRUE
)`;

/**
 * Which of these videos of a channel we have on record, as ours or because they are live or
 * announced; null when we do not watch it.
 */
export async function videosOnRecord(
  sql: Sql,
  { channelId, videoIds }: { channelId: string; videoIds: readonly string[] },
): Promise<string[] | null> {
  const [row] = await sql<{ known: string[] }[]>`
    SELECT ARRAY(
      SELECT v.platform_video_id FROM videos v
      WHERE v.platform_channel_id = s.channel_id
        AND v.platform_video_id = ANY (${[...videoIds]}::text[])
      UNION
      SELECT b.platform_video_id FROM youtube_broadcasts b
      WHERE b.channel_id = s.channel_id AND b.platform_video_id = ANY (${[...videoIds]}::text[])
    ) AS known
    FROM websub_subscriptions s JOIN creators c ON c.id = s.creator_id AND c.status <> 'closed'
    WHERE s.channel_id = ${channelId} AND s.wanted
  `;
  return row?.known ?? null;
}

/**
 * Puts down what YouTube said of a video at `at`. Null when we do not watch its channel. Once it
 * was `edited`, its links are looked at anew (`dueLinkChecks`).
 */
export function recordVideo(
  sql: postgres.Sql,
  video: VideoFacts,
  at: Date,
  { edited = false }: { edited?: boolean } = {},
): Promise<'ours' | 'other' | null> {
  return holdingYouTube(sql, video.channelId, (tx, creatorId) =>
    write(tx, { creatorId, video, at, edited }),
  );
}

/**
 * The streamer says that this video of theirs is about one of our games, whatever its words are
 * (plan 10.2), and which one, if they do. False, and nothing is written, when it is not on a channel
 * of theirs that we watch, or not public.
 */
export async function registerVideo(
  sql: postgres.Sql,
  registered: { creatorId: string; video: VideoFacts; game: string | null; at: Date },
): Promise<boolean> {
  const { video, at, game } = registered;
  const written = await holdingYouTube(sql, video.channelId, async (tx, creatorId) =>
    creatorId === registered.creatorId
      ? write(tx, { creatorId, video, at, edited: false, registered: { by: 'registered', game } })
      : null,
  );
  return written === 'ours';
}

async function write(
  tx: postgres.TransactionSql,
  given: {
    creatorId: string;
    video: VideoFacts;
    at: Date;
    edited: boolean;
    registered?: Pick<Reason, 'by' | 'game'>;
  },
): Promise<'ours' | 'other'> {
  const { creatorId, video, at, edited, registered } = given;
  const [row] = await tx<{ game: string | null; evidence: VideoEvidence; at: Date }[]>`
    SELECT g.slug AS game, v.evidence, v.refreshed_at AS at
    FROM videos v LEFT JOIN games g ON g.id = v.game_id
    WHERE v.platform_video_id = ${video.id}
    FOR UPDATE OF v
  `;
  if (row && row.at > at && !registered) {
    // Whoever looked it up since may not have looked at its links.
    if (edited) {
      await tx`
        UPDATE videos SET links_due_at = ${at}, links_looks = 0
        WHERE platform_video_id = ${video.id}
      `;
    }
    return 'ours';
  }
  // Before the word of its end, which takes this along.
  const leftAlone = await leftAloneSince(tx, video.id);
  await followBroadcast(tx, { creatorId, video, at });

  const games = await tx<{ slug: string; streamNames: string[] }[]>`
    SELECT slug, stream_names AS "streamNames" FROM games ORDER BY slug
  `;
  const match = matchVideo(video, games);
  // A stream was made while it was on, and any other video before it came out.
  const madeBy = video.startedAt ? (video.endedAt ?? at) : (video.publishedAt ?? at);
  const played = await playedBefore(tx, {
    ...{ creatorId, at: madeBy },
    // What is new of one that was left alone is an edit, or a game of ours that they begin to play.
    since: edited || registered || match ? null : leftAlone,
  });
  const known = row?.evidence.seen ?? [];
  /** With the time it was first seen, if it has been. */
  const since = ({ by, game }: Pick<Reason, 'by' | 'game'>): Reason => ({
    ...{ by, game },
    at: known.find((one) => one.by === by && one.game === game)?.at ?? at.toISOString(),
  });
  const others = known.filter((one) => !fromWords(one) && one.by !== registered?.by);
  const news = played.filter(
    (game) => !others.some((one) => one.by === 'played' && one.game === game),
  );
  const seen = [
    ...others,
    ...(registered ? [registered] : []),
    ...(match?.reasons ?? []),
    ...news.map((game) => ({ by: 'played' as const, game })),
  ].map(since);
  if (!video.isPublic || seen.length === 0) {
    if (row) await tx`DELETE FROM videos WHERE platform_video_id = ${video.id}`;
    return 'other';
  }

  // Its title says best which game it is, and then its streamer, whose word is seen first: a
  // description or a tag may only mention one. What they played says it only while that is one game.
  const titled = match?.reasons.find(({ by }) => by === 'title')?.game;
  const said = seen.find(({ by, game }) => by !== 'played' && game !== null)?.game;
  const [only, ...more] = seen.filter(({ by }) => by === 'played');
  const guess = only && more.length === 0 ? only.game : null;
  const game = titled ?? said ?? guess ?? row?.game ?? null;
  // Its length says whether it can be a Short, so its links are looked at once that is known, too.
  const anew = tx`(${edited} OR v.duration_seconds IS DISTINCT FROM EXCLUDED.duration_seconds)`;
  await tx`
    INSERT INTO videos AS v (creator_id, platform, platform_channel_id, platform_video_id, game_id,
                             title, published_at, duration_seconds, evidence, refreshed_at,
                             links_due_at)
    VALUES (${creatorId}, 'youtube', ${video.channelId}, ${video.id},
            (SELECT id FROM games WHERE slug = ${game}), ${jsonbSafe(video.title) as string},
            ${video.publishedAt}, ${video.durationSeconds},
            ${tx.json({ ...row?.evidence, seen } as postgres.JSONValue)}, ${at}, ${at})
    ON CONFLICT (platform, platform_video_id) DO UPDATE
      SET creator_id = EXCLUDED.creator_id, game_id = EXCLUDED.game_id, title = EXCLUDED.title,
          published_at = EXCLUDED.published_at, duration_seconds = EXCLUDED.duration_seconds,
          evidence = EXCLUDED.evidence, refreshed_at = EXCLUDED.refreshed_at,
          links_due_at = CASE WHEN ${anew} THEN EXCLUDED.links_due_at ELSE v.links_due_at END,
          links_looks = CASE WHEN ${anew} THEN 0 ELSE v.links_looks END
  `;
  return 'ours';
}

/** YouTube no longer shows a video, as of `at`: its row goes, and it is not live. */
export async function videoGone(
  sql: postgres.Sql,
  { channelId, videoId, at }: { channelId: string; videoId: string; at: Date },
): Promise<void> {
  await holdingYouTube(sql, channelId, async (tx, creatorId) => {
    await tx`
      DELETE FROM videos
      WHERE platform_channel_id = ${channelId} AND platform_video_id = ${videoId}
        AND refreshed_at <= ${at}
    `;
    await broadcastOver(tx, { creatorId, videoId, endedAt: null, at });
  });
}
