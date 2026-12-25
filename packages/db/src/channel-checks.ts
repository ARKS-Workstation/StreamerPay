import { RETENTION_DAYS } from '@sp/config';
import { newDescriptionCode } from '@sp/domain';
import type postgres from 'postgres';

import { issueCodeIn } from './codes';
import { ChannelTakenError, nameFromChannel, proveChannel } from './sign-in';

/**
 * The YouTube channel check (plan 9.1, T35, design 7.3): a creator who signed in with Google
 * pastes their channel's link and puts a short code in its description. One check is open per
 * creator, for `CHANNEL_CHECK_DAYS`; proving the channel makes it theirs, names them and gives
 * them their code, all at once.
 */

/** How long a check stays open: long enough to come back to, short enough to keep nothing. */
export const CHANNEL_CHECK_DAYS = RETENTION_DAYS.channelChecks;

/** A YouTube channel as the check needs it. */
export interface CheckedChannel {
  platformChannelId: string;
  /** Its handle, or its title when it has none: the creator's code is made from it. */
  name: string;
  displayName: string;
  avatarUrl: string | null;
}

export interface ChannelCheck extends CheckedChannel {
  id: string;
  /** What goes in the description, such as `SP-7K2Q`. */
  code: string;
  expiresAt: Date;
}

interface CheckRow {
  id: string;
  platform_channel_id: string;
  name: string;
  display_name: string;
  avatar_url: string | null;
  code: string;
  expires_at: Date;
}

const toCheck = (row: CheckRow): ChannelCheck => ({
  id: row.id,
  platformChannelId: row.platform_channel_id,
  name: row.name,
  displayName: row.display_name,
  avatarUrl: row.avatar_url,
  code: row.code,
  expiresAt: row.expires_at,
});

/** The creator's open check, or null. */
export async function openChannelCheck(
  sql: postgres.Sql | postgres.TransactionSql,
  creatorId: string,
  now: Date,
): Promise<ChannelCheck | null> {
  const [row] = await sql<CheckRow[]>`
    SELECT id, platform_channel_id, name, display_name, avatar_url, code, expires_at
    FROM channel_checks WHERE creator_id = ${creatorId} AND expires_at > ${now}
  `;
  return row ? toCheck(row) : null;
}

export type StartedCheck =
  | { status: 'open'; check: ChannelCheck }
  /** The channel is this creator's already, and they have a code. */
  | { status: 'yours' }
  /** The channel is another creator's (one channel belongs to one creator, 4.1). */
  | { status: 'taken' };

/**
 * Opens a check of `channel` for the creator, in place of any other. Pasting the same channel
 * again keeps its code, so one already in the description still counts.
 */
export async function startChannelCheck(
  sql: postgres.Sql,
  input: { creatorId: string; channel: CheckedChannel; now: Date; newCode?: () => string },
): Promise<StartedCheck> {
  const { channel, creatorId, now } = input;
  const newCode = input.newCode ?? newDescriptionCode;
  return sql.begin(async (tx) => {
    // One at a time per creator: a double press opens one check.
    await tx`SELECT 1 FROM creators WHERE id = ${creatorId} FOR UPDATE`;
    const [owner] = await tx<{ creator_id: string }[]>`
      SELECT creator_id FROM channels
      WHERE platform = 'youtube' AND platform_channel_id = ${channel.platformChannelId}
    `;
    if (owner && owner.creator_id !== creatorId) return { status: 'taken' };
    if (owner) {
      // One whose code a founder gave to someone else (P13) gets their new one here.
      await issueCodeIn(tx, { creatorId, channelName: channel.name, platform: 'youtube', now });
      return { status: 'yours' };
    }
    const open = await openChannelCheck(tx, creatorId, now);
    if (open?.platformChannelId === channel.platformChannelId) {
      return { status: 'open', check: open };
    }
    await tx`DELETE FROM channel_checks WHERE creator_id = ${creatorId}`;
    const expiresAt = new Date(now.getTime() + CHANNEL_CHECK_DAYS * 86_400_000);
    for (let tries = 0; tries < 20; tries += 1) {
      const [row] = await tx<CheckRow[]>`
        INSERT INTO channel_checks (creator_id, platform_channel_id, name, display_name, avatar_url,
                                    code, created_at, expires_at)
        VALUES (${creatorId}, ${channel.platformChannelId}, ${channel.name},
                ${channel.displayName}, ${channel.avatarUrl}, ${newCode()}, ${now}, ${expiresAt})
        ON CONFLICT (platform_channel_id, code) DO NOTHING
        RETURNING id, platform_channel_id, name, display_name, avatar_url, code, expires_at
      `;
      if (row) return { status: 'open', check: toCheck(row) };
    }
    throw new Error('no free description code');
  });
}

/** Drops the creator's open check ("Not your channel?"). */
export async function dropChannelCheck(sql: postgres.Sql, creatorId: string): Promise<void> {
  await sql`DELETE FROM channel_checks WHERE creator_id = ${creatorId}`;
}

export type ProvedCheck =
  | { status: 'verified'; code: string }
  /** Someone else proved the channel first. */
  | { status: 'taken' }
  /** The check is no longer open: it expired, was replaced, or was already used. */
  | { status: 'gone' };

/**
 * The code was found in the channel's description: the channel becomes the creator's (verified via
 * `description_code`), with the name and picture just `seen`, and their `/c` handle and their own
 * code are made from it. All of it happens, or none.
 */
export async function proveCheckedChannel(
  sql: postgres.Sql,
  input: { creatorId: string; checkId: string; seen: CheckedChannel; now: Date },
): Promise<ProvedCheck> {
  const { creatorId, now } = input;
  try {
    return await sql.begin(async (tx): Promise<ProvedCheck> => {
      await tx`SELECT 1 FROM creators WHERE id = ${creatorId} FOR UPDATE`;
      const [check] = await tx<{ platform_channel_id: string }[]>`
        DELETE FROM channel_checks
        WHERE id = ${input.checkId} AND creator_id = ${creatorId} AND expires_at > ${now}
          AND platform_channel_id = ${input.seen.platformChannelId}
        RETURNING platform_channel_id
      `;
      if (!check) return { status: 'gone' };
      const channel = { ...input.seen, platform: 'youtube' as const };
      await nameFromChannel(tx, creatorId, channel);
      await proveChannel(tx, creatorId, channel, 'description_code', now);
      const { code } = await issueCodeIn(tx, {
        creatorId,
        channelName: channel.name,
        platform: 'youtube',
        now,
      });
      return { status: 'verified', code };
    });
  } catch (error) {
    if (error instanceof ChannelTakenError) return { status: 'taken' };
    throw error;
  }
}

/** Deletes checks that ended without being proved, with what they held of the channel (10.2). */
export async function pruneChannelChecks(
  sql: postgres.Sql,
  now: Date = new Date(),
): Promise<number> {
  const deleted = await sql`DELETE FROM channel_checks WHERE expires_at <= ${now}`;
  return deleted.count;
}
