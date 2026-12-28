import { NOTICE_DAYS } from '@sp/config';
import type { NoticeText } from '@sp/domain';
import type postgres from 'postgres';

import { DecisionRefused } from './decision-refused';
import { creatorNotices } from './notices';
import type { EvidenceSection } from './queue-kinds';
import type { REFERRAL_MATCHES } from './schema/people';

/**
 * What founders decide about two streamers who have something in common, one of whom invited the
 * other (plan 12.3, P33; Creator Terms 36.21 and 36.24). They release the inviter's shares, or ask the
 * inviter first, who has 14 days to explain, and may then void the invitation. The database keeps each
 * of these; `follow-referrals.ts` does what comes of them.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

export type ReferralMatch = (typeof REFERRAL_MATCHES)[number];

/** What both have in common, in words. */
export const MATCH_WORDS: Readonly<Record<ReferralMatch, string>> = {
  bank_account: 'bank account',
  card: 'card',
  bank_account_alike: 'end of the bank account number',
  payout_name: 'payout name',
  device: 'device',
  ip: 'internet address',
};

/** Two streamers of whom one invited the other. */
export interface InvitedPair {
  referrerId: string;
  recruitId: string;
}

/** What a queue item about an invitation is about: the streamer who was invited. */
export const caseSubject = (recruitId: string) => `referral:${recruitId}`;

/**
 * Holds an invitation until the transaction ends, against a check, a decision and a correction at the
 * same moment. A decision in the queue holds its item first and this lock after it, so everybody
 * else does too.
 */
export async function holdInvitation(
  tx: postgres.TransactionSql,
  recruitId: string,
): Promise<void> {
  await tx`
    SELECT FROM founder_queue_items
    WHERE kind = 'identity_check' AND subject = ${caseSubject(recruitId)} AND status = 'open'
    FOR UPDATE
  `;
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${caseSubject(recruitId)}, 0))`;
}

/** Adds a row about a pair: always after the last one, whatever the clock says, since that counts. */
export async function writeCheck(
  tx: postgres.TransactionSql,
  { referrerId, recruitId }: InvitedPair,
  check: {
    result: 'passed' | 'soft' | 'hard';
    matches: readonly ReferralMatch[];
    /** `system:<job>` or `founder:<user id>`. */
    actor: string;
    now: Date;
  },
): Promise<void> {
  await tx`
    INSERT INTO referral_checks
      (referrer_creator_id, referred_creator_id, result, matches, actor, created_at)
    SELECT ${referrerId}, ${recruitId}, ${check.result}, ${[...check.matches]}::text[], ${check.actor},
      greatest(${check.now}::timestamptz, max(created_at) + interval '1 microsecond')
    FROM referral_checks
    WHERE referrer_creator_id = ${referrerId} AND referred_creator_id = ${recruitId}
  `;
}

/** What is known about a pair whose invitation stands: the newest check of the two. */
export interface ReferralCase extends InvitedPair {
  result: 'passed' | 'soft' | 'hard';
  /** The strongest first. */
  matches: ReferralMatch[];
  checkedAt: Date;
}

/** The case of a streamer who was invited; null once the invitation was voided or corrected. */
export async function referralCase(sql: Sql, recruitId: string): Promise<ReferralCase | null> {
  const [found] = await sql<ReferralCase[]>`
    SELECT r.referrer_creator_id AS "referrerId", r.referred_creator_id AS "recruitId", last.result,
      last.matches, last.created_at AS "checkedAt"
    FROM referrals r JOIN LATERAL (
      SELECT result, matches, created_at FROM referral_checks c
      WHERE c.referrer_creator_id = r.referrer_creator_id
        AND c.referred_creator_id = r.referred_creator_id
      ORDER BY created_at DESC, id DESC LIMIT 1
    ) last ON true
    WHERE r.referred_creator_id = ${recruitId}
      AND NOT EXISTS (SELECT 1 FROM referral_voids v WHERE v.referred_creator_id = ${recruitId})
  `;
  return found ?? null;
}

/** How far a founder can read about a case (`QueueKind.readUpTo`): up to the newest check of the two. */
export async function caseReadUpTo(sql: Sql, recruitId: string): Promise<string> {
  const [newest] = await sql<{ id: string }[]>`
    SELECT id FROM referral_checks WHERE referred_creator_id = ${recruitId}
    ORDER BY created_at DESC, id DESC LIMIT 1
  `;
  return newest?.id ?? '';
}

/** The key of the notice in which an inviter was asked: by which decision in the queue. */
export const askedKey = (recruitId: string, itemId: string) =>
  `referral_ask:${recruitId}:${itemId}`;

/** How the key of the notice begins that an invitation was voided: once, wherever it was decided. */
export const VOIDED_KEY = 'referral_void:';

/** When an inviter was asked about what a case is about, and until when they can explain it. */
export interface Asked {
  at: Date;
  /** Null while our email has not reached them (34.8). */
  until: Date | null;
}

/** Null when they were not asked, or when something else was found since. */
export async function lastAsked(sql: Sql, found: ReferralCase, now: Date): Promise<Asked | null> {
  const { referrerId, recruitId, checkedAt } = found;
  const [last] = await sql<{ id: string }[]>`
    SELECT id FROM account_notices
    WHERE creator_id = ${referrerId} AND starts_with(key, ${askedKey(recruitId, '')})
      AND created_at >= ${checkedAt}
    ORDER BY created_at DESC, id DESC LIMIT 1
  `;
  if (!last) return null;
  const notice = (await creatorNotices(sql, referrerId, now)).find(({ id }) => id === last.id);
  if (!notice) return null;
  const { createdAt, startedAt } = notice;
  return { at: createdAt, until: startedAt && addDays(startedAt, NOTICE_DAYS.explain) };
}

const addDays = (from: Date, days: number) => new Date(from.getTime() + days * 86_400_000);

/**
 * A founder says that the two are two people, with all that they are known to have in common. The
 * shares are the inviter's then, and the same match never holds them again (36.21). Of an invitation
 * that is over, nothing is left to release.
 */
export async function acceptMatches(
  tx: postgres.TransactionSql,
  recruitId: string,
  { founderId, now }: { founderId: string; now: Date },
): Promise<{ matches: ReferralMatch[] }> {
  await holdInvitation(tx, recruitId);
  const found = await referralCase(tx, recruitId);
  if (!found) return { matches: [] };
  const { matches } = found;
  await writeCheck(tx, found, { result: 'passed', matches, actor: `founder:${founderId}`, now });
  return { matches };
}

/** Refuses to ask an inviter about what is settled, or what they were asked about already. */
export async function mayBeAsked(
  tx: postgres.TransactionSql,
  recruitId: string,
  now: Date,
): Promise<void> {
  await holdInvitation(tx, recruitId);
  const found = await referralCase(tx, recruitId);
  if (!found || found.result === 'passed') {
    throw new DecisionRefused('This was settled in the meantime, so there is nothing to ask.');
  }
  const asked = await lastAsked(tx, found, now);
  if (asked) {
    throw new DecisionRefused(
      asked.until
        ? `We asked them already, and they have until ${dayOf(asked.until)} to explain it.`
        : 'We asked them already, and our email has not reached them yet.',
    );
  }
}

const dayOf = (at: Date) => at.toISOString().slice(0, 10);

/**
 * A founder says that the two are one person, once the inviter has had their time to explain it. From
 * then on nobody earns on the invitation, and what is held goes to the platform within the hour.
 */
export async function voidInvitation(
  tx: postgres.TransactionSql,
  recruitId: string,
  { founderId, itemId, now }: { founderId: string; itemId: string; now: Date },
): Promise<void> {
  await holdInvitation(tx, recruitId);
  const [voided] = await tx`SELECT 1 FROM referral_voids WHERE referred_creator_id = ${recruitId}`;
  // On the streamer's own page, which settles the item with it (`voidReferral`).
  if (voided) return;
  const found = await referralCase(tx, recruitId);
  if (!found) throw new DecisionRefused('Somebody else is their inviter by now.');
  const asked = await lastAsked(tx, found, now);
  if (!asked) {
    throw new DecisionRefused(
      `Ask the inviter about it first. They have ${NOTICE_DAYS.explain} days to explain (Creator Terms 36.24).`,
    );
  }
  if (!asked.until) {
    throw new DecisionRefused(
      'Our question has not reached the inviter yet, so their time to explain has not begun.',
    );
  }
  if (asked.until > now) {
    throw new DecisionRefused(
      `The inviter has until ${dayOf(asked.until)} to explain it (Creator Terms 36.24).`,
    );
  }
  const reason = `One person, as founder_queue_item:${itemId} says`;
  await tx`SELECT record_referral_void(${recruitId}, ${reason}, ${founderId})`;
}

/** What an inviter has from this streamer's sales that was not paid out, whatever it waits for. */
export async function unpaidShares(
  sql: Sql,
  { referrerId, recruitId }: InvitedPair,
): Promise<number> {
  const [held] = await sql<{ cents: string }[]>`
    SELECT coalesce(sum(${leftOfShare(sql)}), 0) AS cents FROM ${sharesOf(sql)}
    WHERE share.account_id = ${referrerId} AND commission.account_id = ${recruitId}
  `;
  return Number(held?.cents ?? 0);
}

/**
 * The shares in somebody else's sales that are neither paid nor on their way to the bank: `share`, and
 * `commission`, what the invited streamer has from the same sale. Those `inFile` are in a bank file that
 * no founder has taken along yet, so they can still be kept back (`standingHolds`).
 */
export const sharesOf = (sql: Sql, { inFile = false } = {}) => sql`
  ledger_entries share
  JOIN ledger_entries commission ON commission.id = share.source_entry_id
    AND share.account_type = 'creator' AND commission.account_type = 'creator' AND NOT EXISTS (
    SELECT 1 FROM payout_items i JOIN payouts p ON p.id = i.payout_id
    WHERE i.ledger_entry_id = share.id AND i.released_at IS NULL
      AND p.status IN ('exported', 'paid') AND (p.left_at IS NOT NULL OR NOT ${inFile})
  )
`;

/**
 * What of a `share` (`sharesOf`) is on the inviter's account, in cents: what is left of it. That is all of
 * it if the company bears that its sale was taken back, as when that happened while the payout with it was
 * at the bank, and the payout came back.
 */
export const leftOfShare = (sql: Sql) => sql`(
  ledger_line_remaining(share.id) - coalesce((
    SELECT sum(ledger_line_remaining(borne.id)) FROM ledger_entries borne
    WHERE borne.reverses_entry_id = share.id AND borne.line = 'referrer_absorbed'
  ), 0)
)`;

/** How a case stands as a founder opens it: what is known by now, and how long the inviter has. */
export async function caseEvidence(
  sql: Sql,
  recruitId: string,
  now: Date = new Date(),
): Promise<EvidenceSection[]> {
  const found = await referralCase(sql, recruitId);
  if (!found) {
    return [
      { heading: 'Now', text: 'The invitation was voided or corrected. Nothing is held for it.' },
    ];
  }
  const asked = await lastAsked(sql, found, now);
  const same = found.matches.map((match) => MATCH_WORDS[match]).join(', ');
  return [
    {
      heading: 'Now',
      rows: [
        { label: 'The same', value: { text: same || 'Nothing' } },
        { label: 'Not paid out', value: { cents: await unpaidShares(sql, found) } },
        { label: 'Found', value: { at: found.checkedAt.toISOString() } },
        ...(asked ? [{ label: 'Asked', value: { at: asked.at.toISOString() } }] : []),
        ...(asked
          ? [
              {
                label: 'Can explain until',
                value: asked.until
                  ? { at: asked.until.toISOString() }
                  : { text: 'Our email has not reached them yet' },
              },
            ]
          : []),
      ],
    },
  ];
}

/** What the notices to an inviter say, by what is known (`@sp/emails` has the words). */
export interface CaseWords {
  /** We ask them to explain what matches, `until` that day. */
  ask: (about: { matches: ReferralMatch[]; since: Date; until: Date }) => NoticeText;
  /** A founder found that the two are two people. */
  released: (about: { matches: ReferralMatch[] }) => NoticeText;
  /** A founder found that they are one person, by the strongest of the matches. */
  voided: (about: { match: ReferralMatch }) => NoticeText;
}

/** How long before a founder's time is over we say so. */
const WARNING_DAYS = 7;

/**
 * How many cases have waited for almost as long as we promise that they do at most: 30 days for the
 * first word (36.21), and once the inviter has had their time, those of an answer (36.24, 28.3).
 */
export async function lateIdentityChecks(sql: postgres.Sql, now: Date): Promise<number> {
  const open = await sql<{ recruitId: string; openedAt: Date }[]>`
    SELECT split_part(subject, ':', 2) AS "recruitId", created_at AS "openedAt"
    FROM founder_queue_items WHERE kind = 'identity_check' AND status = 'open'
  `;
  let late = 0;
  for (const { recruitId, openedAt } of open) {
    const found = await referralCase(sql, recruitId);
    const asked = found && (await lastAsked(sql, found, now));
    const due = asked
      ? asked.until && addDays(asked.until, NOTICE_DAYS.objection)
      : addDays(openedAt, NOTICE_DAYS.review);
    if (due && addDays(due, -WARNING_DAYS) <= now) late += 1;
  }
  return late;
}
