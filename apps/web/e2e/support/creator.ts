import { randomInt } from 'node:crypto';

import type { Browser, BrowserContextOptions, Page } from '@playwright/test';
import { agreeToTerms, issueCreatorCode } from '@sp/db';

import { creatorTermsVersion } from '../../lib/creator-terms';
import { signedIn, withAdmin } from './db';

/** A creator who has finished signing up: a proved Twitch channel, a code, the terms agreed to. */
export interface E2eCreator {
  userId: string;
  creatorId: string;
  handle: string;
  code: string;
  email: string;
}

/** Makes a creator no other check uses, as a sign-up would leave them. */
export async function newCreator(name?: string): Promise<E2eCreator> {
  const n = randomInt(1_000_000_000);
  const handle = name ?? `plays_${n}`;
  const email = `${handle}.${n}@example.test`;
  return withAdmin(async (sql) => {
    const now = new Date();
    const [user] = await sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    const userId = user?.id ?? '';
    const [creator] = await sql<{ id: string }[]>`
      INSERT INTO creators (user_id, handle) VALUES (${userId}, ${handle}) RETURNING id
    `;
    const creatorId = creator?.id ?? '';
    await sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, login,
                            verified_via)
      VALUES (${creatorId}, 'twitch', ${String(n)}, ${handle}, ${handle}, 'oauth')
    `;
    const { code } = await issueCreatorCode(sql, {
      creatorId,
      channelName: handle,
      platform: 'twitch',
      now,
    });
    await agreeToTerms(sql, {
      userId,
      document: 'creator',
      version: creatorTermsVersion(),
      now,
    });
    return { userId, creatorId, handle, code, email };
  });
}

/** Unlocks their invite link, as reaching the goal does (plan 12.2). */
export async function unlockInvites({ creatorId }: Pick<E2eCreator, 'creatorId'>): Promise<void> {
  await withAdmin(
    (sql) => sql`UPDATE creators SET invite_unlocked_at = now() WHERE id = ${creatorId}`,
  );
}

/** Makes a creator who can invite others. */
export async function newInviter(name?: string): Promise<E2eCreator> {
  const creator = await newCreator(name);
  await unlockInvites(creator);
  return creator;
}

/** A page signed in as `creator`, allowed to read what it copies. */
export async function dashboardOf(
  browser: Browser,
  creator: Pick<E2eCreator, 'userId'>,
  options: BrowserContextOptions & { cookies?: Record<string, string> } = {},
): Promise<Page> {
  const context = await signedIn(browser, creator.userId, 'twitch', {
    permissions: ['clipboard-read', 'clipboard-write'],
    ...options,
  });
  return context.newPage();
}

/** Marks the creator live on Twitch, as an EventSub notification would (plan 10.1). */
export async function goLive(creator: E2eCreator): Promise<void> {
  await withAdmin(async (sql) => {
    await sql`
      INSERT INTO live_status (creator_id, platform, is_live, since)
      VALUES (${creator.creatorId}, 'twitch', true, now())
      ON CONFLICT (creator_id, platform) DO UPDATE SET is_live = true, since = now()
    `;
  });
}

/**
 * Opens a stream of one of our games on their Twitch channel, as monitoring does (plan 10.1). It
 * is seen again tomorrow: nobody looks at Twitch's list here, and a stream that has not been on it
 * for a while no longer counts as showing the game.
 */
export async function streams(
  { creatorId }: Pick<E2eCreator, 'creatorId'>,
  game: string,
): Promise<void> {
  await withAdmin(async (sql) => {
    await sql`
      INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id, game_id,
                           started_at, evidence, refreshed_at)
      SELECT ch.creator_id, 'twitch', ch.platform_channel_id, gen_random_uuid()::text, g.id, now(),
             '{}', now() + interval '1 day'
      FROM channels ch, games g
      WHERE ch.creator_id = ${creatorId} AND ch.platform = 'twitch' AND g.slug = ${game}
    `;
  });
}

/** A video about one of our games on a creator's channel. */
export interface E2eVideo {
  id: string;
  title: string | null;
  /** A game's slug; null when we could not tell which. */
  game: string | null;
  day: string;
}

/** Gives them videos about our games, as the daily look at their channel does (plan 10.2). */
export async function publish(
  { creatorId }: Pick<E2eCreator, 'creatorId'>,
  videos: readonly E2eVideo[],
): Promise<void> {
  await withAdmin(async (sql) => {
    for (const { id, title, game, day } of videos) {
      await sql`
        INSERT INTO videos (creator_id, platform, platform_channel_id, platform_video_id, game_id,
                            title, published_at, evidence)
        VALUES (${creatorId}, 'youtube', 'UCvideosvideosvideosvide', ${id},
                (SELECT id FROM games WHERE slug = ${game}), ${title},
                ${new Date(`${day}T18:00:00Z`)}, '{}')
        ON CONFLICT DO NOTHING
      `;
    }
  });
}

/** Marks them maybe live, as a notice about a new video on their channel does (plan 10.2). */
export async function maybeGoLive(creator: E2eCreator): Promise<void> {
  await withAdmin(async (sql) => {
    await sql`
      INSERT INTO live_status (creator_id, platform, is_live, since, maybe_live_until)
      VALUES (${creator.creatorId}, 'youtube', false, now(), now() + interval '1 hour')
    `;
  });
}
