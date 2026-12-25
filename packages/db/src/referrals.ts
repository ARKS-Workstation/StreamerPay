import { streamerName } from '@sp/domain';
import type postgres from 'postgres';

import { creatorChannels } from './channels';
import { canInvite } from './invites';

/**
 * SQL that is true for a referral (a row of `referrals`, under that name) that counts now: the
 * streamer who was invited and the one who invited them have both agreed to the terms (Creator Terms
 * 1.7, 36.6), the inviter's account is not closed (36.30), and no founder has found that they are one
 * person (P33). The row is written with the account, before its owner can agree to anything, so
 * whatever counts or announces a referral asks this and nothing else. Whose the share of a sale is
 * says the function behind it, for the time the order was started: `sale_referrer` (migration 0102).
 */
export const referralCounts = (sql: postgres.Sql | postgres.TransactionSql) => sql`(
  sale_referrer(referrals.referred_creator_id, 'infinity') IS NOT NULL
)`;

/** Whose invite link somebody came through. */
export interface Inviter {
  creatorId: string;
  /** What we call them: all that the streamer they invite gets to see of them (T51). */
  name: string;
}

/**
 * Who invites with `code`, however it is written, and with an older code of theirs too. Null when
 * it is nobody's, or their invite link does not work.
 */
export async function inviterWith(sql: postgres.Sql, code: string): Promise<Inviter | null> {
  const [found] = await sql<{ creatorId: string; handle: string }[]>`
    SELECT creators.id AS "creatorId", creators.handle
    FROM creator_codes JOIN creators ON creators.id = creator_codes.creator_id
    WHERE lower(creator_codes.code) = lower(${code}) AND ${canInvite(sql)}
  `;
  if (!found) return null;
  const { creatorId, handle } = found;
  return { creatorId, name: streamerName(await creatorChannels(sql, creatorId), handle) };
}

/**
 * Records that a streamer came through `inviterId`'s invite link (plan 12.1), in the transaction
 * that makes their account: the database takes it at no other time, and locks it (T48). Writes
 * nothing, and says so, when the inviter's link has stopped working since it was opened: that is
 * between the two of them and us, and never in the way of a sign-up.
 */
export async function recordReferral(
  tx: postgres.TransactionSql,
  { creatorId, inviterId }: { creatorId: string; inviterId: string },
): Promise<boolean> {
  const written = await tx`
    INSERT INTO referrals (referred_creator_id, referrer_creator_id, captured_via)
    SELECT ${creatorId}::uuid, creators.id, 'invite_link' FROM creators
    WHERE creators.id = ${inviterId} AND creators.id <> ${creatorId}
      AND creators.created_at < now() AND ${canInvite(tx)}
  `;
  return written.count === 1;
}

/** What we call who invited this streamer, for their own eyes (plan 12.6); null when nobody did. */
export async function invitedBy(sql: postgres.Sql, creatorId: string): Promise<string | null> {
  const [inviter] = await sql<{ id: string; handle: string }[]>`
    SELECT creators.id, creators.handle
    FROM referrals JOIN creators ON creators.id = referrals.referrer_creator_id
    WHERE referrals.referred_creator_id = ${creatorId} AND creators.status <> 'closed'
  `;
  return inviter ? streamerName(await creatorChannels(sql, inviter.id), inviter.handle) : null;
}

/** How many streamers somebody invited. With what all of those bring them, it is all they hear. */
export interface InvitedStreamers {
  /** They have agreed to the terms. */
  signedUp: number;
  /** Of these, how many went live with their own link, or had it opened. */
  active: number;
}

/** Counts the streamers that somebody invited (plan 12.6, Creator Terms 36.18). */
export async function invitedStreamers(
  sql: postgres.Sql | postgres.TransactionSql,
  creatorId: string,
): Promise<InvitedStreamers> {
  const [row] = await sql<InvitedStreamers[]>`
    SELECT count(*)::int AS "signedUp", count(creators.activated_at)::int AS active
    FROM referrals JOIN creators ON creators.id = referrals.referred_creator_id
    WHERE referrals.referrer_creator_id = ${creatorId} AND ${referralCounts(sql)}
  `;
  return row ? { ...row } : { signedUp: 0, active: 0 };
}
