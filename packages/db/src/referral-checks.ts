import { samePersonName } from '@sp/domain';
import type postgres from 'postgres';

import { accountsOfCreators } from './accounts';
import { openQueueItem } from './founder-queue';
import type { EvidenceRow } from './queue-kinds';
import {
  caseSubject,
  holdInvitation,
  leftOfShare,
  MATCH_WORDS,
  sharesOf,
  unpaidShares,
  writeCheck,
  type InvitedPair,
  type ReferralMatch,
} from './referral-cases';
import { REFERRAL_MATCHES } from './schema/people';

/**
 * Whether two streamers, one of whom invited the other, are two people (plan 12.3, P33; Creator Terms
 * 36.19 to 36.24). What both accounts have in common is compared and written down in
 * `referral_checks`, and never the thing itself. An inviter's share is held until the newest row of the
 * two says `passed` (`balances.ts`), so a check that never ran cannot pay one.
 *
 * Nothing here releases a share after a match, or takes one away: that is for a founder. Two people of
 * whom nobody has a share that is not paid yet are not compared at all.
 */

/** Whoever has one of these in common with somebody is hardly a second person. The others are shared. */
const HARD: readonly ReferralMatch[] = ['bank_account', 'card'];

/** An internet address says something for this long (plan 12.3). */
const IP_DAYS = 30;

/** The strongest first, for what the founders read. */
const byStrength = (matches: Iterable<ReferralMatch>): ReferralMatch[] => {
  const found = new Set(matches);
  return REFERRAL_MATCHES.filter((match) => found.has(match));
};

export interface ReferralCheck {
  /** `waits`: nothing matches, and there are no payout details of both to compare yet. */
  result: 'passed' | 'soft' | 'hard' | 'waits';
  matches: ReferralMatch[];
  /** Whether that is news. */
  changed: boolean;
}

/**
 * Compares the two and writes down what is new, in the caller's transaction. A founder finds a new
 * match in the queue. Null when the invitation does not stand any more: then nothing is paid on it.
 */
export async function checkReferral(
  tx: postgres.TransactionSql,
  pair: InvitedPair,
  now: Date,
): Promise<ReferralCheck | null> {
  const { referrerId, recruitId } = pair;
  await holdInvitation(tx, recruitId);
  const [stands] = await tx`
    SELECT 1 FROM referrals
    WHERE referred_creator_id = ${recruitId} AND referrer_creator_id = ${referrerId}
      AND NOT EXISTS (SELECT 1 FROM referral_voids v WHERE v.referred_creator_id = ${recruitId})
  `;
  if (!stands) return null;
  const { matches, comparable } = await inCommon(tx, pair, now);
  const { passed, waiting, accepted } = await knownOf(tx, pair);
  // What a founder has accepted once never holds the shares again (36.21), and what waits for a
  // founder goes on waiting when it is no longer seen: an address is forgotten after a month.
  const open = byStrength([...waiting, ...matches.filter((match) => !accepted.has(match))]);
  if (open.length === 0) {
    if (passed) return { result: 'passed', matches: [], changed: false };
    if (!comparable) return { result: 'waits', matches: [], changed: false };
    await writeCheck(tx, pair, { result: 'passed', matches: [], actor: ACTOR, now });
    return { result: 'passed', matches: [], changed: true };
  }
  const result = open.some((match) => HARD.includes(match)) ? 'hard' : 'soft';
  const news = open.filter((match) => !waiting.has(match));
  if (news.length > 0) {
    await writeCheck(tx, pair, { result, matches: open, actor: ACTOR, now });
    await tellFounders(tx, pair, { open, news, now });
  }
  return { result, matches: open, changed: news.length > 0 };
}

const ACTOR = 'system:referral_check';

/** What is on record about a pair. */
async function knownOf(
  tx: postgres.TransactionSql,
  { referrerId, recruitId }: InvitedPair,
): Promise<{
  /** The newest check let the shares go. */
  passed: boolean;
  /** What waits for a founder. */
  waiting: Set<ReferralMatch>;
  /** What a founder has accepted. */
  accepted: Set<ReferralMatch>;
}> {
  const checks = await tx<{ result: string; matches: ReferralMatch[] }[]>`
    SELECT result, matches FROM referral_checks
    WHERE referrer_creator_id = ${referrerId} AND referred_creator_id = ${recruitId}
    ORDER BY created_at DESC, id DESC
  `;
  const [newest] = checks;
  const passed = checks.filter(({ result }) => result === 'passed');
  return {
    passed: newest?.result === 'passed',
    waiting: new Set(newest?.result === 'passed' ? [] : newest?.matches),
    accepted: new Set(passed.flatMap(({ matches }) => matches)),
  };
}

/**
 * What two accounts have in common, and whether they have payout details to compare. A bank account is
 * known by its hash, so two of them say nothing while they were made with different keys.
 */
async function inCommon(
  tx: postgres.TransactionSql,
  { referrerId, recruitId }: InvitedPair,
  now: Date,
): Promise<{ matches: ReferralMatch[]; comparable: boolean }> {
  /** Every account that one of them has had: what they bought before they left and came back counts. */
  const accountsOf = (creator: 'one' | 'other') => tx`(
    SELECT user_id FROM ${accountsOfCreators(tx)} theirs WHERE creator_id = ${tx(creator)}.id
  )`;
  /** The devices of somebody's dashboard and of their own orders, as hashes of their IDs. */
  const devicesOf = (user: 'one' | 'other') => tx`(
    SELECT value_hash FROM account_sightings
    WHERE user_id = ${tx(user)}.user_id AND kind = 'device'
    UNION SELECT device_id FROM orders
    WHERE buyer_user_id IN ${accountsOf(user)} AND paid_at IS NOT NULL AND device_id IS NOT NULL
  )`;
  const since = new Date(now.getTime() - IP_DAYS * 86_400_000);
  /** The same for internet addresses of late, each with the key that its hash was made with. */
  const addressesOf = (user: 'one' | 'other') => tx`(
    SELECT value_hash, key_version FROM account_sightings
    WHERE user_id = ${tx(user)}.user_id AND kind = 'ip' AND seen_at >= ${since}
    UNION SELECT ip_hmac, ip_key_version FROM orders
    WHERE buyer_user_id IN ${accountsOf(user)} AND paid_at >= ${since} AND ip_hmac IS NOT NULL
  )`;
  /** The key that somebody's present bank account was hashed with. */
  const keyOf = (creator: 'one' | 'other') => tx`(
    SELECT hmac_key_version FROM payout_profiles WHERE creator_id = ${tx(creator)}.id
    ORDER BY version DESC LIMIT 1
  )`;
  const [found] = await tx<
    (Record<Exclude<ReferralMatch, 'payout_name'>, boolean> & {
      names: string[];
      otherNames: string[];
      comparable: boolean;
    })[]
  >`
    SELECT
      EXISTS (
        SELECT 1 FROM payout_profiles p JOIN payout_profiles q
          ON q.account_hmac = p.account_hmac AND q.hmac_key_version = p.hmac_key_version
        WHERE p.creator_id = one.id AND q.creator_id = other.id
      ) AS bank_account,
      EXISTS (
        SELECT 1 FROM payout_profiles p JOIN payout_profiles q
          ON q.account_end_hmac = p.account_end_hmac AND q.hmac_key_version = p.hmac_key_version
        WHERE p.creator_id = one.id AND q.creator_id = other.id
      ) AS bank_account_alike,
      EXISTS (
        SELECT 1 FROM orders p JOIN orders q ON q.card_fingerprint = p.card_fingerprint
        WHERE p.buyer_user_id IN ${accountsOf('one')} AND q.buyer_user_id IN ${accountsOf('other')}
          AND p.paid_at IS NOT NULL AND q.paid_at IS NOT NULL
      ) AS card,
      EXISTS (${devicesOf('one')} INTERSECT ${devicesOf('other')}) AS device,
      EXISTS (${addressesOf('one')} INTERSECT ${addressesOf('other')}) AS ip,
      ARRAY (SELECT payout_name FROM payout_profiles WHERE creator_id = one.id) AS names,
      ARRAY (SELECT payout_name FROM payout_profiles WHERE creator_id = other.id) AS "otherNames",
      coalesce(${keyOf('one')} = ${keyOf('other')}, false) AS comparable
    FROM creators one, creators other WHERE one.id = ${referrerId} AND other.id = ${recruitId}
  `;
  if (!found) throw new Error('no such pair of streamers');
  const { names, otherNames, comparable, ...seen } = found;
  const payoutName = names.some((name) => otherNames.some((other) => samePersonName(name, other)));
  const same = {
    ...{ ...seen, payout_name: payoutName },
    // Of the very same account it says nothing more.
    bank_account_alike: seen.bank_account_alike && !seen.bank_account,
  };
  return { matches: REFERRAL_MATCHES.filter((match) => same[match]), comparable };
}

/**
 * Brings the case to the founders: with the weekly review, or at once when both have a bank account or
 * a card in common. Then the two accounts themselves are flagged as well (P33).
 */
async function tellFounders(
  tx: postgres.TransactionSql,
  pair: InvitedPair,
  { open, news, now }: { open: ReferralMatch[]; news: ReferralMatch[]; now: Date },
): Promise<void> {
  const [match] = open;
  if (!match) return;
  const facts = await whoTheyAre(tx, pair);
  const { opened } = await openQueueItem(tx, {
    ...{ kind: 'identity_check', subject: caseSubject(pair.recruitId), now },
    evidence: { match, held_cents: await unpaidShares(tx, pair), facts },
  });
  const hard = news.find((one) => HARD.includes(one));
  if (!hard) return;
  // A case that was open for less told nobody at once, and does not now: then a flag has to.
  let urgent = !opened;
  for (const [creatorId, other] of [
    [pair.referrerId, 'a streamer they invited'],
    [pair.recruitId, 'the streamer who invited them'],
  ] as const) {
    const summary = `The same ${MATCH_WORDS[hard]} as ${other}`;
    const flag = await openQueueItem(tx, {
      ...{ kind: 'fraud_flag', subject: `creator:${creatorId}`, now },
      evidence: { summary, facts, ...(urgent ? { urgent } : {}) },
    });
    if (flag.opened) urgent = false;
  }
}

/** Who the two are, for the founders: the names of their pages, and when the one joined. */
export async function whoTheyAre(
  tx: postgres.TransactionSql,
  { referrerId, recruitId }: InvitedPair,
): Promise<EvidenceRow[]> {
  const [who] = await tx<{ inviter: string; invited: string; at: Date }[]>`
    SELECT one.handle AS inviter, other.handle AS invited, other.created_at AS at
    FROM creators one, creators other WHERE one.id = ${referrerId} AND other.id = ${recruitId}
  `;
  if (!who) throw new Error('no such pair of streamers');
  return [
    { label: 'Invited by', value: { code: who.inviter } },
    { label: 'Invited', value: { code: who.invited } },
    { label: 'Signed up', value: { at: who.at.toISOString() } },
  ];
}

/** What a run of checks did. */
export interface ReferralChecks {
  /** The pairs that were compared. */
  checked: number;
  /** Those of which something is known now that was not before. */
  changed: number;
  /** Those that went wrong. An older answer may let their shares go: nobody may pay them on it. */
  failed: (InvitedPair & { error: unknown })[];
}

/**
 * Checks every two streamers of whom one has a share in the other's sales that is not paid yet, each
 * pair in a transaction of its own. It can be run at any time and any number of times: before each
 * batch is drafted, so that no share is paid on an old answer (36.21), and once a day, so that a founder
 * has time to decide before that.
 */
export async function checkReferrals(sql: postgres.Sql, now: Date): Promise<ReferralChecks> {
  const run: ReferralChecks = { checked: 0, changed: 0, failed: [] };
  for (const pair of await unpaidPairs(sql)) {
    try {
      const check = await sql.begin((tx) => checkReferral(tx, pair, now));
      if (!check) continue;
      run.checked += 1;
      if (check.changed) run.changed += 1;
    } catch (error) {
      run.failed.push({ ...pair, error });
    }
  }
  return run;
}

/**
 * Checks a streamer with who invited them and with whom they invited, in the transaction that saves
 * their payout details (P33): what was not to compare before can be compared now.
 */
export async function checkReferralsOf(
  tx: postgres.TransactionSql,
  creatorId: string,
  now: Date,
): Promise<void> {
  for (const pair of await unpaidPairs(tx, creatorId)) await checkReferral(tx, pair, now);
}

/** Those of whom one has a share in the other's sales that has not left: all of them, or one's own. */
const unpaidPairs = (sql: postgres.Sql | postgres.TransactionSql, creatorId?: string) => sql<
  InvitedPair[]
>`
  SELECT DISTINCT r.referrer_creator_id AS "referrerId", r.referred_creator_id AS "recruitId"
  FROM referrals r
  JOIN ${sharesOf(sql, { inFile: true })} ON share.account_id = r.referrer_creator_id
    AND commission.account_id = r.referred_creator_id
  WHERE ${leftOfShare(sql)} <> 0
    AND NOT EXISTS (SELECT 1 FROM referral_voids v WHERE v.referred_creator_id = r.referred_creator_id)
    ${creatorId === undefined ? sql`` : sql`AND ${creatorId} IN (r.referrer_creator_id, r.referred_creator_id)`}
  ORDER BY r.referred_creator_id
`;
