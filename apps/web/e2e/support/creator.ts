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

/** A page signed in as `creator`, allowed to read what it copies. */
export async function dashboardOf(
  browser: Browser,
  creator: E2eCreator,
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

/** Marks them maybe live, as a notice about a new video on their channel does (plan 10.2). */
export async function maybeGoLive(creator: E2eCreator): Promise<void> {
  await withAdmin(async (sql) => {
    await sql`
      INSERT INTO live_status (creator_id, platform, is_live, since, maybe_live_until)
      VALUES (${creator.creatorId}, 'youtube', false, now(), now() + interval '1 hour')
    `;
  });
}
