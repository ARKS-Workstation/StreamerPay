import { isEmailSyntaxOk, isUuid, normalizeEmail, streamerName } from '@sp/domain';
import type postgres from 'postgres';

import type { ClosingCause } from './closing';
import { foundFraud } from './creator-tiers';
import { payoutHolds, type PayoutHold } from './holds';
import { referralCounts } from './referrals';
import { creatorHasAgreed, lastAgreed } from './terms';

/**
 * Streamers as the founders see them (plan 14.2 Creators): the list, what a founder looks for in
 * it, and one account with all that belongs to it. Only the console reads this.
 */

/** Where an account stands. */
export const CREATOR_STANDINGS = [
  /** It works. */
  'open',
  /** They signed in, and have not agreed to the Creator Terms: nothing works yet (1.7). */
  'joining',
  'suspended',
  'closed',
] as const;
export type CreatorStanding = (typeof CREATOR_STANDINGS)[number];

export const CREATOR_TIERS = ['full', 'limited'] as const;
export type CreatorTier = (typeof CREATOR_TIERS)[number];

const standing = (sql: postgres.Sql) => sql`CASE
  WHEN creators.status IN ('suspended', 'closed') THEN creators.status
  WHEN ${creatorHasAgreed(sql)} THEN 'open' ELSE 'joining' END`;

/** A streamer in the list. */
export interface CreatorRow {
  id: string;
  /** Their page's name, which stays theirs for good. */
  handle: string;
  /** What we call them: their channel's name, or else the page's. */
  name: string;
  tier: CreatorTier;
  standing: CreatorStanding;
  /** The code that they share; null before they prove a channel. */
  code: string | null;
  platforms: ('twitch' | 'youtube')[];
  /** Cases about their account that are open. */
  openCases: number;
  joinedAt: Date;
}

type StoredRow = Omit<CreatorRow, 'name' | 'platforms'> & {
  channels: { platform: 'twitch' | 'youtube'; displayName: string | null }[];
};

const rowColumns = (sql: postgres.Sql) => sql`
  creators.id, creators.handle, creators.tier, ${standing(sql)} AS standing,
  creators.created_at AS "joinedAt",
  (SELECT k.code FROM creator_codes k WHERE k.creator_id = creators.id AND k.is_primary) AS code,
  (SELECT count(*)::int FROM account_cases a
   WHERE a.creator_id = creators.id AND a.ended_at IS NULL) AS "openCases",
  (SELECT coalesce(jsonb_agg(jsonb_build_object('platform', h.platform, 'displayName',
     h.display_name) ORDER BY h.verified_at, h.id), '[]')
   FROM channels h WHERE h.creator_id = creators.id) AS channels
`;

const toRow = ({ channels, ...row }: StoredRow): CreatorRow => ({
  ...row,
  name: streamerName(channels, row.handle),
  platforms: [...new Set(channels.map(({ platform }) => platform))],
});

export interface CreatorFilter {
  /** Null: every account that is not closed. */
  standing: CreatorStanding | null;
  tier: CreatorTier | null;
}

const filtered = (sql: postgres.Sql, { standing: at, tier }: CreatorFilter) => sql`
  ${at === null ? sql`creators.status <> 'closed'` : sql`${standing(sql)} = ${at}`}
  ${tier === null ? sql`` : sql`AND creators.tier = ${tier}`}
`;

/** Streamers, whoever joined last first, `limit` at a time: those who joined before `before`, an ID. */
export async function listCreators(
  sql: postgres.Sql,
  options: CreatorFilter & { before?: string | null; limit: number },
): Promise<CreatorRow[]> {
  const before = options.before && isUuid(options.before) ? options.before : null;
  const rows = await sql<StoredRow[]>`
    SELECT ${rowColumns(sql)} FROM creators
    WHERE ${filtered(sql, options)} AND (${before}::uuid IS NULL OR (created_at, id) < (
      SELECT c.created_at, c.id FROM creators c WHERE c.id = ${before}::uuid
    ))
    ORDER BY created_at DESC, id DESC LIMIT ${options.limit}
  `;
  return rows.map(toRow);
}

/** How many accounts stand where, by tier. */
export async function creatorCounts(
  sql: postgres.Sql,
): Promise<{ standing: CreatorStanding; tier: CreatorTier; count: number }[]> {
  const rows = await sql<{ standing: CreatorStanding; tier: CreatorTier; count: number }[]>`
    SELECT ${standing(sql)} AS standing, tier, count(*)::int AS count FROM creators GROUP BY 1, 2
  `;
  return rows.map((row) => ({ ...row }));
}

/**
 * The streamers whose page name, code, channel or address holds what a founder typed, or whose ID it
 * is, up to `limit`: whoever it names exactly first, and then whoever joined last. A code that they
 * had before finds them too, and so does a closed account.
 */
export async function findCreators(
  sql: postgres.Sql,
  typed: string,
  limit: number,
): Promise<CreatorRow[]> {
  const words = typed.trim().replace(/^@/, '');
  if (words === '') return [];
  const address = isEmailSyntaxOk(words) ? normalizeEmail(words) : null;
  const id = isUuid(words) ? words : null;
  const holds = `%${words.replace(/[\\%_]/g, '\\$&')}%`;
  const exact = sql`(
    creators.id = ${id}::uuid OR creators.handle = lower(${words}) OR u.email_normalized = ${address}
    OR EXISTS (SELECT FROM creator_codes k
               WHERE k.creator_id = creators.id AND lower(k.code) = lower(${words}))
    OR EXISTS (SELECT FROM channels h
               WHERE h.creator_id = creators.id AND h.platform_channel_id = ${words})
  )`;
  const rows = await sql<StoredRow[]>`
    SELECT ${rowColumns(sql)} FROM creators JOIN users u ON u.id = creators.user_id
    WHERE ${exact} OR creators.handle ILIKE ${holds} OR u.email ILIKE ${holds}
      OR EXISTS (SELECT FROM creator_codes k
                 WHERE k.creator_id = creators.id AND k.code ILIKE ${holds})
      OR EXISTS (SELECT FROM channels h WHERE h.creator_id = creators.id
                 AND (h.login ILIKE ${holds} OR h.display_name ILIKE ${holds}))
    ORDER BY ${exact} IS TRUE DESC, creators.created_at DESC, creators.id DESC
    LIMIT ${limit}
  `;
  return rows.map(toRow);
}

/** The account whose page has this name; null for nobody. */
export async function creatorByHandle(sql: postgres.Sql, handle: string): Promise<string | null> {
  const [creator] = await sql<{ id: string }[]>`SELECT id FROM creators WHERE handle = ${handle}`;
  return creator?.id ?? null;
}

/** Another streamer, as a link to their profile needs them. */
export interface CreatorLink {
  id: string;
  name: string;
  handle: string;
}

export interface CreatorProfile extends CreatorRow {
  /** Null once the account is deleted and no money is on its way. */
  email: string | null;
  /** Since when one of our games was played on their channel and their link worked (10.3). */
  activatedAt: Date | null;
  inviteUnlockedAt: Date | null;
  firstPayoutAt: Date | null;
  /** They or a founder paused tips, recaps and playtest invitations until then. */
  pausedUntil: Date | null;
  /** The Creator Terms that they agreed to last. */
  agreed: { version: string; at: Date } | null;
  /** The Twitch and Google accounts that they sign in with. */
  signIns: { provider: 'twitch' | 'google'; lastAt: Date }[];
  /**
   * Every code of theirs: the one they share first, then the newest. One that has `sold` had a
   * credited sale, or a paid one that is not attributed yet, and stays theirs (6.9).
   */
  codes: { code: string; primary: boolean; since: Date; sold: boolean }[];
  channels: {
    platform: 'twitch' | 'youtube';
    platformChannelId: string;
    login: string | null;
    displayName: string | null;
    verifiedVia: 'oauth' | 'description_code';
    verifiedAt: Date;
  }[];
  /** Who invited them, if anybody did. */
  referral: {
    by: CreatorLink;
    since: Date;
    /** A founder put it right. */
    corrected: boolean;
    /** They are one person, as a founder confirmed. */
    voided: boolean;
    /** The inviter's account is closed: while it is, no sale pays them for it (36.30). */
    ended: boolean;
    /** Both agreed to the terms, and none of the above stands in the way. */
    counts: boolean;
  } | null;
  /** How many streamers they invited, and how many of these became active. */
  invited: { joined: number; active: number };
  /** Why their payouts are on hold, and since when. */
  holds: PayoutHold[];
  /** A founder confirmed a sign of fraud about them, which keeps them on the limited tier. */
  foundFraud: boolean;
  closure: { at: Date; cause: ClosingCause; mayReturn: boolean } | null;
}

/** One streamer with all that a founder looks at before they decide something; null for nobody. */
export async function getCreator(
  sql: postgres.Sql,
  id: string,
  now: Date,
): Promise<CreatorProfile | null> {
  if (!isUuid(id)) return null;
  const [row] = await sql<
    (StoredRow &
      Pick<
        CreatorProfile,
        | 'email'
        | 'activatedAt'
        | 'inviteUnlockedAt'
        | 'firstPayoutAt'
        | 'pausedUntil'
        | 'foundFraud'
      > & {
        userId: string;
        closedAt: Date | null;
        cause: ClosingCause | null;
        mayReturn: boolean | null;
      })[]
  >`
    SELECT ${rowColumns(sql)}, u.id AS "userId", u.email, creators.activated_at AS "activatedAt",
           creators.invite_unlocked_at AS "inviteUnlockedAt",
           creators.first_payout_at AS "firstPayoutAt", creators.paused_until AS "pausedUntil",
           (SELECT ${foundFraud(sql)} FROM creators c WHERE c.id = creators.id) AS "foundFraud",
           x.closed_at AS "closedAt", x.cause, x.may_return_at IS NOT NULL AS "mayReturn"
    FROM creators JOIN users u ON u.id = creators.user_id
    LEFT JOIN creator_closures x ON x.creator_id = creators.id AND x.reopened_at IS NULL
    WHERE creators.id = ${id}
  `;
  if (!row) return null;
  const { userId, closedAt, cause, mayReturn, pausedUntil, foundFraud: found, ...stored } = row;
  const [agreed, signIns, codes, channels, [referral], [invited], holds] = await Promise.all([
    lastAgreed(sql, userId, 'creator'),
    sql<CreatorProfile['signIns']>`
      SELECT provider, updated_at AS "lastAt" FROM oauth_identities
      WHERE user_id = ${userId} ORDER BY updated_at DESC, id
    `,
    sql<CreatorProfile['codes']>`
      SELECT code, is_primary AS primary, created_at AS since, EXISTS (
        SELECT FROM orders o WHERE o.creator_code_id = creator_codes.id
          AND (o.attribution = 'credited' OR (o.attribution IS NULL AND o.paid_at IS NOT NULL))
      ) AS sold
      FROM creator_codes
      WHERE creator_id = ${id} ORDER BY is_primary DESC, created_at DESC, id DESC
    `,
    sql<CreatorProfile['channels']>`
      SELECT platform, platform_channel_id AS "platformChannelId", login,
             display_name AS "displayName", verified_via AS "verifiedVia",
             verified_at AS "verifiedAt"
      FROM channels WHERE creator_id = ${id} ORDER BY verified_at, id
    `,
    sql<
      {
        id: string;
        handle: string;
        names: { displayName: string | null }[];
        since: Date;
        corrected: boolean;
        voided: boolean;
        ended: boolean;
        counts: boolean;
      }[]
    >`
      SELECT c.id, c.handle, referrals.locked_at AS since,
             referrals.corrected_at IS NOT NULL AS corrected,
             EXISTS (SELECT FROM referral_voids v WHERE v.referred_creator_id = ${id}) AS voided,
             c.status = 'closed' AS ended, ${referralCounts(sql)} AS counts,
             (SELECT coalesce(jsonb_agg(jsonb_build_object('displayName', h.display_name)
                ORDER BY h.verified_at, h.id), '[]')
              FROM channels h WHERE h.creator_id = c.id) AS names
      FROM referrals JOIN creators c ON c.id = referrals.referrer_creator_id
      WHERE referrals.referred_creator_id = ${id}
    `,
    sql<{ joined: number; active: number }[]>`
      SELECT count(*)::int AS joined, count(c.activated_at)::int AS active
      FROM referrals JOIN creators c ON c.id = referrals.referred_creator_id
      WHERE referrals.referrer_creator_id = ${id} AND ${referralCounts(sql)}
    `,
    payoutHolds(sql, id),
  ]);
  return {
    ...toRow(stored),
    email: stored.email,
    activatedAt: stored.activatedAt,
    inviteUnlockedAt: stored.inviteUnlockedAt,
    firstPayoutAt: stored.firstPayoutAt,
    pausedUntil: pausedUntil && pausedUntil > now ? pausedUntil : null,
    agreed,
    signIns: signIns.map((one) => ({ ...one })),
    codes: codes.map((one) => ({ ...one })),
    channels: channels.map((one) => ({ ...one })),
    referral: referral
      ? {
          by: {
            id: referral.id,
            handle: referral.handle,
            name: streamerName(referral.names, referral.handle),
          },
          since: referral.since,
          corrected: referral.corrected,
          voided: referral.voided,
          ended: referral.ended,
          counts: referral.counts,
        }
      : null,
    invited: { joined: invited?.joined ?? 0, active: invited?.active ?? 0 },
    holds,
    foundFraud: found,
    closure: closedAt && cause ? { at: closedAt, cause, mayReturn: mayReturn ?? false } : null,
  };
}
