import {
  chatName,
  type ChatChannel,
  type ChatCommand,
  type ChatGame,
  type ChatReplies,
  type ChatStreamer,
  type PlatformChannel,
} from '@sp/domain';
import type postgres from 'postgres';

import { hasPage } from './codes';
import { isPreLaunch, listStoreGames, type StoreGame } from './games';
import { canInvite, unlockInvites } from './invites';
import { linkWorked } from './missing-links';
import { showsItsGame, videoShowsItsGame } from './stream-game';
import { creatorHasAgreed } from './terms';
import { isDoubtful } from './videos';

/** The streamer that a chat command's code belongs to (plan 9.8). */
export interface ChatCreator extends ChatStreamer {
  creatorId: string;
  /** The code that was asked for, which may be an older one of theirs. */
  codeId: string;
  /** Whether their invite link works. */
  canInvite: boolean;
  /** Their channels, by which a bot that asks from one of them is known. */
  channels: PlatformChannel[];
}

/**
 * Whose chat commands `code` is for, however it is written. Null when it is nobody's, and when the
 * commands have stopped: the streamer has not agreed to the terms, is suspended, or has closed
 * their account (Creator Terms 30.3).
 */
export async function chatCreator(sql: postgres.Sql, code: string): Promise<ChatCreator | null> {
  const [found] = await sql<
    (Omit<ChatCreator, 'name' | 'channels'> & { channels: (PlatformChannel & ChatChannel)[] })[]
  >`
    SELECT asked.id AS "codeId", creators.id AS "creatorId", own.code, creators.handle,
           ${hasPage(sql)} AS "hasPage", ${canInvite(sql)} AS "canInvite",
           (SELECT coalesce(jsonb_agg(jsonb_build_object('platform', ch.platform,
              'platformChannelId', ch.platform_channel_id, 'displayName', ch.display_name,
              'login', ch.login) ORDER BY ch.verified_at, ch.id), '[]')
            FROM channels ch WHERE ch.creator_id = creators.id) AS channels
    FROM creator_codes asked
    JOIN creators ON creators.id = asked.creator_id
    JOIN creator_codes own ON own.creator_id = creators.id AND own.is_primary
    WHERE lower(asked.code) = lower(${code}) AND creators.status IN ('active', 'paused')
      AND ${creatorHasAgreed(sql)}
  `;
  return found ? { ...found, name: chatName(found.channels, found.handle) } : null;
}

/**
 * The game a streamer shows now, on Twitch or in a live video on YouTube (`stream-game.ts`), or else
 * the one of their latest stream or video that we found (plan 9.8), and not one that is only
 * announced or that may be about any game. Null when we found none, or only one that the store has
 * retired.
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
      SELECT videos.game_id, videos.published_at, ${videoShowsItsGame(sql)}
      FROM videos JOIN games g ON g.id = videos.game_id
      LEFT JOIN youtube_broadcasts b ON b.platform_video_id = videos.platform_video_id
      WHERE videos.creator_id = ${creatorId} AND NOT ${isDoubtful(sql)}
        AND (b.platform_video_id IS NULL OR b.started_at IS NOT NULL)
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
  creator: Pick<ChatCreator, 'creatorId' | 'codeId' | 'channels'> | null;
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

/** Somebody used a chat command. */
export interface CommandHit extends Pick<ChatCreator, 'creatorId' | 'codeId'> {
  command: ChatCommand;
  /**
   * Whether the bot asked from the streamer's own channel. Only then is it evidence, for their
   * activation and for unlocking invites (plan 9.8, AT-40): anybody can ask our address.
   */
  verified: boolean;
  now: Date;
}

/**
 * Counts one use of a command, per code, command and minute. A minute is verified once one of its
 * uses is; its count has all of them, which is only good for statistics. A verified one can unlock
 * the streamer's invites (12.2), and one with their link says that no stream of theirs is without
 * it (10.4). For that it takes the streamer before their code, as a sign-in does.
 */
export async function countCommand(
  sql: postgres.Sql,
  { creatorId, codeId, command, verified, now }: CommandHit,
): Promise<void> {
  const count = (db: postgres.Sql | postgres.TransactionSql) => db`
    INSERT INTO command_hits (code_id, command, minute, count, verified)
    VALUES (${codeId}, ${command}, date_trunc('minute', ${now}::timestamptz), 1, ${verified})
    ON CONFLICT (code_id, command, minute) DO UPDATE
    SET count = command_hits.count + 1, verified = command_hits.verified OR EXCLUDED.verified
  `;
  if (!verified) {
    await count(sql);
    return;
  }
  await sql.begin(async (tx) => {
    await unlockInvites(tx, { creatorId, now, by: 'command' });
    if (command !== 'earn') await linkWorked(tx, { creatorId, at: now });
    await count(tx);
  });
}
