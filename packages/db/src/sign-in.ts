import { NOTICE_DAYS } from '@sp/config';
import {
  codeCandidates,
  neutralDigits,
  normalizeEmail,
  canonicalEmail,
  readTwitchLogin,
  sameMailbox,
  type NoticeText,
} from '@sp/domain';
import type postgres from 'postgres';

import { accountAt, makeAccountAt } from './accounts';
import { writeAudit } from './audit';
import { creatorChannels } from './channels';
import { holdClosedCreator, reopenCreator } from './closing';
import { issueCreatorCode } from './codes';
import { recordLeadEngaged, recordLeadEngagedWithin } from './engagement';
import { watchTwitchChannel } from './eventsub';
import { queueMessage, type TransactionalQueue } from './messages';
import { tellCreator } from './notices';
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

type Provider = 'twitch' | 'google';

/** A person back from a platform's sign-in, with what the platform proved about them. */
export interface PlatformSignIn {
  provider: Provider;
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

/**
 * Sends what a sign-in has us tell somebody, in case it was not them: that another Twitch or Google
 * account signed in to theirs, or that it came back with another address.
 */
export interface SignInMail {
  /** Asked for only when there is something to tell. */
  queue: () => Promise<TransactionalQueue>;
  requestId: string;
  /** The notice about another Twitch or Google account. `others` can sign in there already. */
  added: (news: {
    provider: Provider;
    hadAnother: boolean;
    others: readonly Provider[];
  }) => NoticeText;
}

/** The email about an account that came back, as the worker knows it (`messages.template_id`). */
export const CAME_BACK_TEMPLATE_ID = 'account.came_back';

export interface SignedInCreator {
  userId: string;
  creatorId: string;
  /** The creator's primary code; null until a channel is proved (a Google sign-up, M1a.26). */
  code: string | null;
  /** This sign-in made the creator. */
  newCreator: boolean;
  /** They had closed their account, and have it back with this sign-in. */
  reopened: boolean;
  /** Their first sign-in with this Twitch or Google account, or the first since they came back. */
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

/** We closed the account that this platform account had: they come back once a founder lets them. */
export class ClosedAccountError extends Error {
  constructor() {
    super('this platform account belongs to a StreamerPay account that we closed');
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
 * - the user, found by the platform identity, else by the mailbox of the verified address (a buyer
 *   or a creator who signed up with the other platform keeps one account), else made;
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
 * Somebody who had closed their account, or whom a founder lets back to it, comes back with the Twitch
 * or Google account they had then, as with a new sign-up: their code and page name are the same
 * (Creator Terms 30.7).
 * While sign-ups are closed, only someone who is a creator already can sign in.
 * The account is made in one transaction; the code follows in its own, and making it is
 * idempotent, so a sign-in that stops between them finishes at the next one.
 *
 * Another way to sign in to a streamer's account, and an account that comes back, are in the audit log:
 * new bank details that follow within 30 days are looked at (`aboutToWatch` in `payout-details.ts`).
 * With `mail`, the owner hears of it too.
 */
export async function signInCreator(
  sql: postgres.Sql,
  input: PlatformSignIn,
  mail: SignInMail | null = null,
): Promise<SignedInCreator> {
  const email = canonicalEmail(input.email);
  const made = await sql.begin(async (tx) => {
    const found = await findOrMakeUser(tx, input, email, mail);
    const { creatorId, newCreator, reopened } = await findOrMakeCreator(tx, found, input, mail);
    const { userId, newIdentity } = found;
    await keepScopes(tx, userId, input);
    if (input.channel) {
      if (!newCreator) await nameFromChannel(tx, creatorId, input.channel);
      await proveChannel(tx, creatorId, input.channel, 'oauth', input.now);
    }
    await linkLead(tx, creatorId, input, email);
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
    return {
      ...{ userId, creatorId, newCreator, reopened, referred },
      newIdentity: newIdentity || reopened,
    };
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
 * nothing is kept of them. An account that is closed stays closed here, and its identity with it:
 * whoever kept another one, for the games in it, gets in by the address.
 */
export async function signInKnown(
  sql: postgres.Sql,
  input: Omit<PlatformSignIn, 'lead' | 'inviterId' | 'signupsOpen'>,
  mail: SignInMail | null = null,
): Promise<{ userId: string } | null> {
  try {
    const person = { ...input, lead: null, inviterId: null, signupsOpen: false };
    const { userId } = await signInCreator(sql, person, mail);
    return { userId };
  } catch (error) {
    if (!(error instanceof SignupsClosedError || error instanceof ClosedAccountError)) throw error;
  }
  return sql.begin(async (tx) => {
    const owner = await identityOwner(tx, input);
    const userId = owner && !owner.deleted ? owner.userId : await holdUserAt(tx, input.email);
    if (userId === null) return null;
    if (!owner) await addIdentity(tx, userId, input);
    if (!owner || owner.deleted) await noteAddedSignIn(tx, userId, input, mail);
    await keepScopes(tx, userId, input);
    return { userId };
  });
}

type PlatformAccount = Pick<PlatformSignIn, 'provider' | 'subject'>;
type PlatformIdentity = PlatformAccount & Pick<PlatformSignIn, 'scopes'>;

/** What they allow us now. An identity that is still a closed account's keeps nothing. */
const keepScopes = (
  tx: postgres.TransactionSql,
  userId: string,
  input: PlatformIdentity & Pick<PlatformSignIn, 'now'>,
) => tx`
  UPDATE oauth_identities SET scopes = ${[...input.scopes]}, updated_at = ${input.now}
  WHERE provider = ${input.provider} AND provider_subject = ${input.subject}
    AND user_id = ${userId}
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

/**
 * Whose a platform identity is, and whether they have deleted that account. It is held from here on,
 * and the account is read after that: whoever closes one holds its identities first.
 */
async function identityOwner(
  tx: postgres.TransactionSql,
  { provider, subject }: Pick<PlatformSignIn, 'provider' | 'subject'>,
): Promise<{ userId: string; deleted: boolean } | null> {
  const [identity] = await tx<{ userId: string }[]>`
    SELECT user_id AS "userId" FROM oauth_identities
    WHERE provider = ${provider} AND provider_subject = ${subject}
    FOR UPDATE
  `;
  if (!identity) return null;
  const [live] = await tx`
    SELECT 1 FROM users WHERE id = ${identity.userId} AND deleted_at IS NULL
  `;
  return { userId: identity.userId, deleted: !live };
}

/** Holds the account whose mailbox a verified address is; null when nobody has one. */
async function holdUserAt(tx: postgres.TransactionSql, email: string): Promise<string | null> {
  const account = await accountAt(tx, email);
  if (!account) return null;
  const [held] = await tx<{ id: string }[]>`
    SELECT id FROM users
    WHERE id = ${account.id} AND email = ${account.email} AND deleted_at IS NULL FOR UPDATE
  `;
  return held?.id ?? null;
}

const addIdentity = (tx: postgres.TransactionSql, userId: string, input: PlatformIdentity) => tx`
  INSERT INTO oauth_identities (user_id, provider, provider_subject, scopes)
  VALUES (${userId}, ${input.provider}, ${input.subject}, ${[...input.scopes]})
  ON CONFLICT (provider, provider_subject) DO NOTHING
`;

/**
 * A Twitch or Google account signed in to a streamer's account by its verified address: one that is new
 * to it, or one that belongs to a closed account and stays with that. The audit log has every time, since
 * bank details that follow are looked at (`aboutToWatch` in `payout-details.ts`). The owner hears of each
 * of them once in 30 days, by email and on their dashboard: whoever did it may have their mailbox.
 *
 * Nobody hears of the one that the streamer's account was made with: there is nobody else to tell yet.
 * That one can be the stranger, so the notice about the next one names all that open the account.
 */
async function noteAddedSignIn(
  tx: postgres.TransactionSql,
  userId: string,
  { provider, subject, now }: Pick<PlatformSignIn, 'provider' | 'subject' | 'now'>,
  mail: SignInMail | null,
  /** It had another streamer's account with us, which its owner closed and can have back. */
  { hadAnother = false }: { hadAnother?: boolean } = {},
): Promise<void> {
  const [streamer] = await tx<
    { creatorId: string; identity: string; others: Provider[]; told: boolean }[]
  >`
    SELECT c.id AS "creatorId", i.id AS identity, ARRAY(
      SELECT o.provider FROM oauth_identities o
      WHERE o.user_id = c.user_id AND o.id <> i.id ORDER BY o.created_at, o.id
    ) AS others, EXISTS (
      SELECT FROM audit_log a
      WHERE a.entity = 'creator:' || c.id AND a.action = 'creator.sign_in_add'
        AND a.after->>'identity' = i.id::text
        AND a.at > ${new Date(now.getTime() - NOTICE_DAYS.bankWatch * 86_400_000)}
    ) AS told
    FROM creators c, oauth_identities i
    WHERE c.user_id = ${userId} AND c.status <> 'closed'
      AND i.provider = ${provider} AND i.provider_subject = ${subject}
  `;
  if (!streamer) return;
  const { creatorId, identity, others, told } = streamer;
  await writeAudit(
    tx,
    {
      actor: 'system:sign-in',
      action: 'creator.sign_in_add',
      entity: `creator:${creatorId}`,
      after: { provider, identity },
    },
    now,
  );
  if (!mail || told) return;
  await tellCreator(tx, await mail.queue(), {
    creatorId,
    notice: mail.added({ provider, hadAnother, others }),
    key: `sign_in_add:${identity}:${now.getTime()}`,
    requestId: mail.requestId,
    now,
  });
}

/** The Twitch and Google accounts that can sign in to an account, the first one first. */
const signInsOf = (tx: postgres.TransactionSql, userId: string) => tx<PlatformAccount[]>`
  SELECT provider, provider_subject AS subject FROM oauth_identities
  WHERE user_id = ${userId} ORDER BY created_at, id
`;

/**
 * Those that could sign in to it before it was a streamer's, or while that side of it was closed: they
 * got in on a page for players, and there was no streamer to tell (`signInKnown`). From this sign-in on
 * they open the dashboard, so each of them is noted as one that was added with it.
 */
async function noteEarlierSignIns(
  tx: postgres.TransactionSql,
  userId: string,
  earlier: readonly PlatformAccount[],
  { provider, subject, now }: PlatformAccount & Pick<PlatformSignIn, 'now'>,
  mail: SignInMail | null,
): Promise<void> {
  for (const one of earlier) {
    if (one.provider === provider && one.subject === subject) continue;
    await noteAddedSignIn(tx, userId, { ...one, now }, mail);
  }
}

/**
 * A closed account is back with its owner, on the address that their Twitch or Google account has now
 * (`to`). When that is another one than before, the address before hears of it: whoever has only the
 * Twitch or Google account could have done this, and nothing else would tell the owner.
 */
async function noteReturn(
  tx: postgres.TransactionSql,
  { creatorId, from, to, now }: { creatorId: string; from: string; to: string; now: Date },
  mail: SignInMail | null,
): Promise<void> {
  const people = await tx<{ id: string; email: string | null }[]>`
    SELECT id, email FROM users WHERE id IN (${from}, ${to})
  `;
  const at = (id: string) => people.find((person) => person.id === id)?.email ?? null;
  // Forgotten by now, unless money waited for them while the account was closed.
  const [before, after] = [at(from), at(to)];
  // One that only looks like the other is another person's mailbox at some providers.
  const same = before !== null && after !== null && sameMailbox(before, after);
  const address = before === null ? 'forgotten' : same ? 'same' : 'other';
  const entity = `creator:${creatorId}`;
  const action = 'creator.come_back';
  await writeAudit(tx, { actor: 'system:sign-in', action, entity, after: { address } }, now);
  if (!mail || !before || same) return;
  await queueMessage(tx, await mail.queue(), {
    kind: 'security_notice',
    ...{ recipient: before, creatorId, requestId: mail.requestId, now },
    templateId: CAME_BACK_TEMPLATE_ID,
    idempotencyKey: `came_back:${creatorId}:${now.getTime()}`,
  });
}

/** The account that a sign-in is for. */
interface SigningIn {
  userId: string;
  /** The streamer's account that its owner closed, and the deleted account that it is on. */
  closed: { creatorId: string; from: string } | null;
}

async function findOrMakeUser(
  tx: postgres.TransactionSql,
  input: PlatformSignIn,
  email: string,
  mail: SignInMail | null,
): Promise<SigningIn & { newIdentity: boolean }> {
  const owner = await identityOwner(tx, input);
  if (owner && !owner.deleted) return { userId: owner.userId, newIdentity: false, closed: null };
  // The same mailbox is the same person: their buyer account, or the other platform's sign-up.
  // Somebody may close that very account meanwhile, and then this is a new one.
  let userId: string | null = null;
  for (let tries = 0; userId === null && tries < 3; tries += 1) {
    await makeAccountAt(tx, email);
    userId = await holdUserAt(tx, email);
  }
  if (userId === null) throw new Error('the user could not be made');
  if (owner) {
    // They can have back the account that they had with it, unless we closed it.
    const closed = await holdClosedCreator(tx, owner.userId);
    if (!closed?.mayReturn) throw new ClosedAccountError();
    const { creatorId } = closed;
    return { userId, newIdentity: false, closed: { creatorId, from: owner.userId } };
  }
  const added = await addIdentity(tx, userId, input);
  if (added.count === 1) {
    await noteAddedSignIn(tx, userId, input, mail);
    return { userId, newIdentity: true, closed: null };
  }
  // Two sign-ins of one account at once: the first to commit made the identity.
  return { ...(await findOrMakeUser(tx, input, email, mail)), newIdentity: true };
}

async function findOrMakeCreator(
  tx: postgres.TransactionSql,
  { userId, closed }: SigningIn,
  input: PlatformSignIn,
  mail: SignInMail | null,
): Promise<{ creatorId: string; newCreator: boolean; reopened: boolean }> {
  const had = (creatorId: string) => ({ creatorId, newCreator: false, reopened: false });
  const find = async () => {
    const [row] = await tx<{ id: string }[]>`
      SELECT id FROM creators WHERE user_id = ${userId} FOR UPDATE
    `;
    return row?.id ?? null;
  };
  const existing = await find();
  if (existing) {
    // The Twitch or Google account belongs to a closed one, and got in by the address alone.
    if (closed) await noteAddedSignIn(tx, userId, input, mail, { hadAnother: true });
    return had(existing);
  }
  // Nothing is kept of someone who cannot join: the user made above goes with the transaction.
  if (!input.signupsOpen) throw new SignupsClosedError();
  if (closed) {
    // Read before those of the closed account come along, which its owner knows.
    const earlier = await signInsOf(tx, userId);
    await reopenCreator(tx, { ...closed, to: userId, now: input.now });
    await noteReturn(tx, { ...closed, to: userId, now: input.now }, mail);
    await noteEarlierSignIns(tx, userId, earlier, input, mail);
    return { ...had(closed.creatorId), reopened: true };
  }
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
    if (row) {
      // Read once the streamer's account is there: whoever adds one at this moment finds it.
      await noteEarlierSignIns(tx, userId, await signInsOf(tx, userId), input, mail);
      return { creatorId: row.id, newCreator: true, reopened: false };
    }
    const raced = await find();
    if (raced) return had(raced);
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
  email: string,
): Promise<void> {
  const [linked] = await tx`SELECT 1 FROM leads WHERE creator_id = ${creatorId}`;
  if (linked) return;
  const tokenLeadId = token?.leadId ?? null;
  const [lead] = await tx<{ id: string }[]>`
    SELECT id FROM leads
    WHERE creator_id IS NULL
      AND (id = ${tokenLeadId}::uuid OR email_normalized = ${normalizeEmail(email)})
    ORDER BY (id = ${tokenLeadId}::uuid) DESC NULLS LAST
    LIMIT 1
    FOR UPDATE
  `;
  if (!lead) return;
  await tx`UPDATE leads SET status = 'signed_up', creator_id = ${creatorId} WHERE id = ${lead.id}`;
  const messageId = lead.id === tokenLeadId ? token?.messageId : null;
  await recordLeadEngagedWithin(tx, { leadId: lead.id, messageId, now, source: 'oauth_callback' });
}
