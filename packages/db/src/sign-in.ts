import {
  codeCandidates,
  neutralDigits,
  normalizeEmail,
  canonicalEmail,
  readTwitchLogin,
} from '@sp/domain';
import type postgres from 'postgres';

import { creatorChannels } from './channels';
import { issueCreatorCode } from './codes';
import { recordLeadEngaged, recordLeadEngagedWithin } from './engagement';
import { watchTwitchChannel } from './eventsub';
import { recordReaction } from './reactions';
import { recordReferral } from './referrals';
import { watchYouTubeChannel } from './websub';

/** A platform channel proved by its OAuth sign-in (plan 9.1: Twitch's account is its channel). */
export interface ProvedChannel {
  platform: 'twitch' | 'youtube';
  /** The platform's stable ID for the channel. */
  platformChannelId: string;
  displayName: string;
  /** The channel's name as its URL writes it (a Twitch login): the code is made from it. */
  name: string;
  /** Where the platform keeps its picture, already checked (`channelAvatarUrl`). */
  avatarUrl?: string | null;
}

/** A person back from a platform's sign-in, with what the platform proved about them. */
export interface PlatformSignIn {
  provider: 'twitch' | 'google';
  /** The platform's stable ID for the account. */
  subject: string;
  /** The account's verified address. */
  email: string;
  /** The scopes the platform granted (recorded; the token itself is never stored, 10.6). */
  scopes: readonly string[];
  /** The channel the sign-in proves, if it proves one (Twitch does; Google does not, M1a.26). */
  channel: ProvedChannel | null;
  /** The lead a `/join?t=` token named, carried through the sign-in's state (T31, T34). */
  lead: { leadId: string; messageId: string } | null;
  /** The creator whose invite link they came through and confirmed (plan 12.1), from the state. */
  inviterId: string | null;
  /** Whether a new creator may be made (the `signups_open` setting, M1a.28). */
  signupsOpen: boolean;
  now: Date;
}

export interface SignedInCreator {
  userId: string;
  creatorId: string;
  /** The creator's primary code; null until a channel is proved (a Google sign-up, M1a.26). */
  code: string | null;
  /** This sign-in made the creator. */
  newCreator: boolean;
  /** Their first sign-in with this Twitch or Google account. */
  newIdentity: boolean;
  /** This sign-in recorded who invited them. */
  referred: boolean;
}

/** Sign-ups are closed, and this sign-in would have made a new creator. */
export class SignupsClosedError extends Error {
  constructor() {
    super('sign-ups are closed');
    this.name = 'SignupsClosedError';
  }
}

/** The account was closed: its platform identity cannot open a new one. */
export class ClosedAccountError extends Error {
  constructor() {
    super('this platform account belongs to a closed StreamerPay account');
    this.name = 'ClosedAccountError';
  }
}

/** The channel is another creator's (one channel belongs to one creator, 4.1). */
export class ChannelTakenError extends Error {
  constructor() {
    super('this channel belongs to another creator');
    this.name = 'ChannelTakenError';
  }
}

/**
 * Signs a creator in from a platform's OAuth callback (plan 9.1), making whatever is missing:
 * - the user, found by the platform identity, else by the verified address (a buyer or a creator
 *   who signed up with the other platform keeps one account), else made;
 * - the `oauth_identities` row with the granted scopes, and never a token (10.6);
 * - the creator, with a `/c/<handle>` made from the channel name like its code (P13), or a
 *   neutral one until a channel is proved: the handle is public, so it is never made from the
 *   address or the account's own name;
 * - the channel, verified via OAuth, its display name refreshed on each sign-in;
 * - the code (`issueCreatorCode`), once a channel is proved, and a new one for a creator whose
 *   code a founder gave to someone else (P13);
 * - for a Twitch channel, its place on the list of channels to watch (10.1), which the worker
 *   takes up with Twitch: a sign-in never waits for that;
 * - the lead: one the `/join` token named, else one with the same address, moves to `signed_up`
 *   and is linked to the creator (9.1 "behind the scenes"), which ends its sequence. A completed
 *   sign-in engages it (`lead.engaged`, 11.7), credited to the email's variant with a token (T34);
 * - the sign-in itself, as a fast signal for the last email they had from us (11.6);
 * - who invited them, when this sign-in makes the creator and only then (12.1): somebody who has an
 *   account already cannot be referred, and a lead can (T17).
 * While sign-ups are closed, only someone who is a creator already can sign in.
 * The account is made in one transaction; the code follows in its own, and making it is
 * idempotent, so a sign-in that stops between them finishes at the next one.
 */
export async function signInCreator(
  sql: postgres.Sql,
  input: PlatformSignIn,
): Promise<SignedInCreator> {
  const email = canonicalEmail(input.email);
  const emailNormalized = normalizeEmail(email);
  const made = await sql.begin(async (tx) => {
    const { userId, newIdentity } = await findOrMakeUser(tx, input, email, emailNormalized);
    await keepScopes(tx, input);
    const { creatorId, newCreator } = await findOrMakeCreator(tx, userId, input);
    if (input.channel) {
      if (!newCreator) await nameFromChannel(tx, creatorId, input.channel);
      await proveChannel(tx, creatorId, input.channel, 'oauth', input.now);
    }
    await linkLead(tx, creatorId, input, emailNormalized);
    const leadId = input.lead?.leadId ?? null;
    await recordReaction(tx, { creatorId, leadId }, 'signed_in', { at: input.now });
    if (input.channel?.platform === 'twitch') {
      const twitchUserId = input.channel.platformChannelId;
      await watchTwitchChannel(tx, { creatorId, twitchUserId, now: input.now });
    }
    // Last: it holds the inviter's own row, for as short as can be.
    const referred =
      newCreator && input.inviterId !== null
        ? await recordReferral(tx, { creatorId, inviterId: input.inviterId })
        : false;
    return { userId, creatorId, newCreator, newIdentity, referred };
  });
  // Also a lead that is somebody else's by now: its email was passed on, and led to a sign-in.
  if (input.lead) {
    await recordLeadEngaged(sql, {
      leadId: input.lead.leadId,
      messageId: input.lead.messageId,
      now: input.now,
      source: 'oauth_callback',
    });
  }
  const channel = input.channel ?? (await provedBefore(sql, made.creatorId));
  const code = channel
    ? (
        await issueCreatorCode(sql, {
          creatorId: made.creatorId,
          channelName: channel.name,
          platform: channel.platform,
          now: input.now,
        })
      ).code
    : await primaryCode(sql, made.creatorId);
  return { ...made, code };
}

/**
 * Signs in whoever has an account already, for a page that gives nobody a new one (`/activate`): a
 * creator as `signInCreator` does, and anybody else, such as a reviewer with a free copy, by the
 * platform identity or the verified address. Null when nobody has an account with either, and then
 * nothing is kept of them.
 */
export async function signInKnown(
  sql: postgres.Sql,
  input: Omit<PlatformSignIn, 'lead' | 'inviterId' | 'signupsOpen'>,
): Promise<{ userId: string } | null> {
  const person = { ...input, lead: null, inviterId: null, signupsOpen: false };
  try {
    const { userId } = await signInCreator(sql, person);
    return { userId };
  } catch (error) {
    if (!(error instanceof SignupsClosedError)) throw error;
  }
  const email = canonicalEmail(input.email);
  const emailNormalized = normalizeEmail(email);
  return sql.begin(async (tx) => {
    const [known] = await tx`
      SELECT 1 FROM users
      WHERE deleted_at IS NULL AND id IN (
        SELECT id FROM users WHERE email_normalized = ${emailNormalized} AND deleted_at IS NULL
        UNION ALL
        SELECT user_id FROM oauth_identities
        WHERE provider = ${input.provider} AND provider_subject = ${input.subject})
      FOR UPDATE
    `;
    if (!known) return null;
    const { userId } = await findOrMakeUser(tx, person, email, emailNormalized);
    await keepScopes(tx, input);
    return { userId };
  });
}

const keepScopes = (
  tx: postgres.TransactionSql,
  input: Pick<PlatformSignIn, 'provider' | 'subject' | 'scopes' | 'now'>,
) => tx`
  UPDATE oauth_identities SET scopes = ${[...input.scopes]}, updated_at = ${input.now}
  WHERE provider = ${input.provider} AND provider_subject = ${input.subject}
`;

async function primaryCode(sql: postgres.Sql, creatorId: string): Promise<string | null> {
  const [primary] = await sql<{ code: string }[]>`
    SELECT code FROM creator_codes WHERE creator_id = ${creatorId} AND is_primary
  `;
  return primary?.code ?? null;
}

/** A channel the creator has proved, for a sign-in that proves none itself (Google). */
async function provedBefore(
  sql: postgres.Sql,
  creatorId: string,
): Promise<Pick<ProvedChannel, 'platform' | 'name'> | null> {
  const [first] = await creatorChannels(sql, creatorId);
  return first ? { platform: first.platform, name: first.login ?? first.displayName ?? '' } : null;
}

async function findOrMakeUser(
  tx: postgres.TransactionSql,
  input: PlatformSignIn,
  email: string,
  emailNormalized: string,
): Promise<{ userId: string; newIdentity: boolean }> {
  const known = async () => {
    const [row] = await tx<{ user_id: string; deleted_at: Date | null }[]>`
      SELECT i.user_id, u.deleted_at
      FROM oauth_identities i JOIN users u ON u.id = i.user_id
      WHERE i.provider = ${input.provider} AND i.provider_subject = ${input.subject}
      FOR UPDATE OF i
    `;
    if (row?.deleted_at) throw new ClosedAccountError();
    return row?.user_id ?? null;
  };
  const existing = await known();
  if (existing) return { userId: existing, newIdentity: false };
  // The same address is the same person: their buyer account, or the other platform's sign-up.
  await tx`
    INSERT INTO users (email, email_normalized) VALUES (${email}, ${emailNormalized})
    ON CONFLICT (email_normalized) WHERE deleted_at IS NULL DO NOTHING
  `;
  const [user] = await tx<{ id: string }[]>`
    SELECT id FROM users WHERE email_normalized = ${emailNormalized} AND deleted_at IS NULL
    FOR UPDATE
  `;
  if (!user) throw new Error('the user could not be made');
  await tx`
    INSERT INTO oauth_identities (user_id, provider, provider_subject, scopes)
    VALUES (${user.id}, ${input.provider}, ${input.subject}, ${[...input.scopes]})
    ON CONFLICT (provider, provider_subject) DO NOTHING
  `;
  // Two sign-ins of one account at once: the first to commit made the identity.
  return { userId: (await known()) ?? user.id, newIdentity: true };
}

async function findOrMakeCreator(
  tx: postgres.TransactionSql,
  userId: string,
  input: PlatformSignIn,
): Promise<{ creatorId: string; newCreator: boolean }> {
  const find = async () => {
    const [row] = await tx<{ id: string }[]>`
      SELECT id FROM creators WHERE user_id = ${userId} FOR UPDATE
    `;
    return row?.id ?? null;
  };
  const existing = await find();
  if (existing) return { creatorId: existing, newCreator: false };
  // Nothing is kept of someone who cannot join: the user made above goes with the transaction.
  if (!input.signupsOpen) throw new SignupsClosedError();
  // The handle as the code is made: the channel name and a free variant, or a neutral one.
  const name = input.channel?.name ?? '';
  const platform = input.channel?.platform ?? (input.provider === 'google' ? 'youtube' : 'twitch');
  let tries = 0;
  for (const candidate of codeCandidates(name, platform, neutralDigits())) {
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO creators (user_id, handle) VALUES (${userId}, ${candidate.toLowerCase()})
      ON CONFLICT DO NOTHING
      RETURNING id
    `;
    if (row) return { creatorId: row.id, newCreator: true };
    const raced = await find();
    if (raced) return { creatorId: raced, newCreator: false };
    tries += 1;
    if (tries > 2000) break;
  }
  throw new Error('no free handle');
}

/**
 * Gives a creator who signed up without a channel (Google) the handle of the first one they prove,
 * in place of the neutral one, as their code is about to be made from it too. A creator who has
 * proved a channel keeps their handle for good: links to their page carry it.
 */
export async function nameFromChannel(
  tx: postgres.TransactionSql,
  creatorId: string,
  channel: Pick<ProvedChannel, 'name' | 'platform'>,
): Promise<void> {
  const [named] = await tx`
    SELECT 1 FROM channels WHERE creator_id = ${creatorId}
    UNION ALL SELECT 1 FROM creator_codes WHERE creator_id = ${creatorId} LIMIT 1
  `;
  if (named) return;
  let tries = 0;
  for (const candidate of codeCandidates(channel.name, channel.platform, neutralDigits())) {
    const handle = candidate.toLowerCase();
    const [free] = await tx`
      SELECT 1 WHERE NOT EXISTS (
        SELECT 1 FROM creators WHERE handle = ${handle} AND id <> ${creatorId}
      )
    `;
    if (free) {
      // Taken between the look and the update: on to the next name, the transaction unharmed.
      const taken = await tx
        .savepoint(async (sp) => {
          await sp`UPDATE creators SET handle = ${handle} WHERE id = ${creatorId}`;
          return false;
        })
        .catch((error: unknown) => {
          if ((error as { code?: string }).code === '23505') return true;
          throw error;
        });
      if (!taken) return;
    }
    tries += 1;
    if (tries > 2000) return;
  }
}

/**
 * Records a channel as the creator's, however they proved it, or refreshes its public name,
 * picture and Twitch login. A YouTube channel also goes on the list of channels to watch (10.2),
 * which the worker takes up with the hub. Throws `ChannelTakenError` when it is another creator's.
 */
export async function proveChannel(
  tx: postgres.TransactionSql,
  creatorId: string,
  channel: ProvedChannel,
  verifiedVia: 'oauth' | 'description_code',
  now: Date,
): Promise<void> {
  const avatarUrl = channel.avatarUrl ?? null;
  const login = channel.platform === 'twitch' ? readTwitchLogin(channel.name) : null;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, avatar_url,
                          login, verified_via, verified_at)
    VALUES (${creatorId}, ${channel.platform}, ${channel.platformChannelId},
            ${channel.displayName}, ${avatarUrl}, ${login}, ${verifiedVia}, ${now})
    ON CONFLICT (platform, platform_channel_id) DO UPDATE
      SET display_name = EXCLUDED.display_name, avatar_url = EXCLUDED.avatar_url,
          login = EXCLUDED.login, refreshed_at = ${now}
      WHERE channels.creator_id = EXCLUDED.creator_id
    RETURNING id
  `;
  if (!row) throw new ChannelTakenError();
  if (channel.platform === 'youtube') {
    await watchYouTubeChannel(tx, { creatorId, channelId: channel.platformChannelId, now });
  }
}

async function linkLead(
  tx: postgres.TransactionSql,
  creatorId: string,
  { lead: token, now }: PlatformSignIn,
  emailNormalized: string,
): Promise<void> {
  const [linked] = await tx`SELECT 1 FROM leads WHERE creator_id = ${creatorId}`;
  if (linked) return;
  const tokenLeadId = token?.leadId ?? null;
  const [lead] = await tx<{ id: string }[]>`
    SELECT id FROM leads
    WHERE creator_id IS NULL
      AND (id = ${tokenLeadId}::uuid OR email_normalized = ${emailNormalized})
    ORDER BY (id = ${tokenLeadId}::uuid) DESC NULLS LAST
    LIMIT 1
    FOR UPDATE
  `;
  if (!lead) return;
  await tx`UPDATE leads SET status = 'signed_up', creator_id = ${creatorId} WHERE id = ${lead.id}`;
  const messageId = lead.id === tokenLeadId ? token?.messageId : null;
  await recordLeadEngagedWithin(tx, { leadId: lead.id, messageId, now, source: 'oauth_callback' });
}
