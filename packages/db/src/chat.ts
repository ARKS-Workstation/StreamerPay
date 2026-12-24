import {
  chatName,
  type ChatChannel,
  type ChatCommand,
  type ChatGame,
  type ChatReplies,
  type ChatStreamer,
} from '@sp/domain';
import type postgres from 'postgres';

import { hasPage } from './codes';
import { isPreLaunch, listStoreGames, type StoreGame } from './games';
import { canInvite } from './invites';
import { showsItsGame } from './streams';
import { creatorHasAgreed } from './terms';

/** The streamer that a chat command's code belongs to (plan 9.8). */
export interface ChatCreator extends ChatStreamer {
  creatorId: string;
  /** The code that was asked for, which may be an older one of theirs. */
  codeId: string;
  /** Whether their invite link works. */
  canInvite: boolean;
}

/**
 * Whose chat commands `code` is for, however it is written. Null when it is nobody's, and when the
 * commands have stopped: the streamer has not agreed to the terms, is suspended, or has closed
 * their account (Creator Terms 30.3).
 */
export async function chatCreator(sql: postgres.Sql, code: string): Promise<ChatCreator | null> {
  const [found] = await sql<(Omit<ChatCreator, 'name'> & { channels: ChatChannel[] })[]>`
    SELECT asked.id AS "codeId", creators.id AS "creatorId", own.code, creators.handle,
           ${hasPage(sql)} AS "hasPage", ${canInvite(sql)} AS "canInvite",
           (SELECT coalesce(jsonb_agg(jsonb_build_object('displayName', ch.display_name,
              'login', ch.login) ORDER BY ch.verified_at, ch.id), '[]')
            FROM channels ch WHERE ch.creator_id = creators.id) AS channels
    FROM creator_codes asked
    JOIN creators ON creators.id = asked.creator_id
    JOIN creator_codes own ON own.creator_id = creators.id AND own.is_primary
    WHERE lower(asked.code) = lower(${code}) AND creators.status IN ('active', 'paused')
      AND ${creatorHasAgreed(sql)}
  `;
  if (!found) return null;
  const { channels, ...creator } = found;
  return { ...creator, name: chatName(channels, creator.handle) };
}

/**
 * The game a streamer shows now, on Twitch or in a live video on YouTube, or else the one of their
 * latest stream or video that we found (plan 9.8). Null when we found none, or only one that the
 * store has retired.
 */
export async function chatGame(sql: postgres.Sql, creatorId: string): Promise<ChatGame | null> {
  const [game] = await sql<
    (Pick<ChatGame, 'slug' | 'title' | 'live'> & Pick<StoreGame, 'status'>)[]
  >`
    SELECT g.slug, g.title, g.status, shown.live
    FROM (
      SELECT streams.game_id, coalesce(streams.ended_at, streams.started_at) AS at,
             coalesce(l.is_live, false) AND ${showsItsGame(sql)} AS live
      FROM streams
      LEFT JOIN live_status l ON l.creator_id = streams.creator_id AND l.platform = 'twitch'
      WHERE streams.creator_id = ${creatorId}
      UNION ALL
      SELECT videos.game_id, videos.published_at, b.platform_video_id IS NOT NULL
      FROM videos
      LEFT JOIN youtube_broadcasts b
        ON b.platform_video_id = videos.platform_video_id AND b.started_at IS NOT NULL
      WHERE videos.creator_id = ${creatorId}
    ) shown
    JOIN games g ON g.id = shown.game_id AND g.status <> 'retired'
    ORDER BY shown.live DESC, shown.at DESC NULLS LAST
    LIMIT 1
  `;
  if (!game) return null;
  const { status, ...shown } = game;
  return { ...shown, preLaunch: isPreLaunch({ status }) };
}

/** A reply, and whose code it was made for: null when nobody's works. */
export interface ChatReply {
  text: string;
  creator: Pick<ChatCreator, 'creatorId' | 'codeId'> | null;
}

/** What a chat bot gets for `command` with `code` now; `code` is null for what can be none. */
export async function chatReply(
  sql: postgres.Sql,
  replies: ChatReplies,
  command: ChatCommand,
  code: string | null,
): Promise<ChatReply> {
  const creator = code === null ? null : await chatCreator(sql, code);
  if (command === 'earn') {
    return { text: replies.earn(creator?.canInvite ? creator : null), creator };
  }
  if (!creator) return { text: replies.noCode, creator };
  const preLaunch = (await listStoreGames(sql)).every(isPreLaunch);
  if (command === 'code') return { text: replies.code(creator, preLaunch), creator };
  return {
    text: replies.game(creator, await chatGame(sql, creator.creatorId), preLaunch),
    creator,
  };
}
