import { NOTICE_DAYS } from '@sp/config';
import type postgres from 'postgres';

import { openQueueItem } from './founder-queue';
import type { TransactionalQueue } from './messages';
import { tellCreator } from './notices';
import {
  askedKey,
  caseSubject,
  holdInvitation,
  leftOfShare,
  referralCase,
  sharesOf,
  unpaidShares,
  VOIDED_KEY,
  type CaseWords,
  type InvitedPair,
  type ReferralMatch,
} from './referral-cases';
import { whoTheyAre } from './referral-checks';
import { moveVoidedShare, takeBorneShare } from './reversals';

/**
 * What comes of the founders' decisions about invitations (plan 12.3; Creator Terms 36.21 and 36.24):
 * the inviter is asked, and told what was decided, and the shares of an invitation that was voided go
 * to the platform. All of it follows from what is on record, so it can be done at any time, again, and
 * by two at once.
 */

export interface FollowedReferrals {
  /** Inviters who were asked to explain a match. */
  asked: number;
  /** Inviters who were told what was decided. */
  told: number;
  /** Sales whose share went to the platform. */
  moved: number;
  /** What went wrong, by the invited streamer or the order. The next run tries it again. */
  failed: { subject: string; error: unknown }[];
}

export interface ReferralsToFollow {
  queue: TransactionalQueue;
  words: CaseWords;
  requestId: string;
  now: Date;
}

export async function followReferrals(
  sql: postgres.Sql,
  deps: ReferralsToFollow,
): Promise<FollowedReferrals> {
  const failed: FollowedReferrals['failed'] = [];
  /** Does something for each, in a transaction of its own, and counts what was done. */
  const each = async <T>(
    items: readonly T[],
    subject: (item: T) => string,
    work: (tx: postgres.TransactionSql, item: T) => Promise<boolean>,
  ) => {
    let done = 0;
    for (const item of items) {
      try {
        if (await sql.begin((tx) => work(tx, item))) done += 1;
      } catch (error) {
        failed.push({ subject: subject(item), error });
      }
    }
    return done;
  };
  const invited = ({ recruitId }: { recruitId: string }) => caseSubject(recruitId);
  const asked = await each(await toAsk(sql), invited, (tx, one) => ask(tx, one, deps));
  const released = await each(await releasedAfterAsking(sql), invited, (tx, one) =>
    tell(tx, one, deps, deps.words.released(one)),
  );
  const voided = await each(await voidedUntold(sql), invited, (tx, one) =>
    tell(tx, one, deps, deps.words.voided({ match: one.matches[0] ?? 'ip' })),
  );
  const moved = await each(
    await voidedShares(sql),
    ({ orderId }) => `order:${orderId}`,
    async (tx, { orderId }) => {
      await tx`SELECT FROM orders WHERE id = ${orderId} FOR NO KEY UPDATE`;
      return (
        (await moveVoidedShare(tx, orderId, deps.now)) ||
        (await takeBorneShare(tx, orderId, deps.now))
      );
    },
  );
  return { asked, told: released + voided, moved, failed };
}

/** Whom a founder wants to be asked, and who was not (`askedKey`). */
const toAsk = (sql: postgres.Sql) => sql<(InvitedPair & { itemId: string })[]>`
  SELECT q.id AS "itemId", r.referred_creator_id AS "recruitId",
    r.referrer_creator_id AS "referrerId"
  FROM founder_queue_items q
  JOIN referrals r ON q.subject = 'referral:' || r.referred_creator_id::text
  WHERE q.kind = 'identity_check' AND q.resolution = 'ask'
    AND NOT EXISTS (
      SELECT 1 FROM account_notices n
      WHERE n.creator_id = r.referrer_creator_id
        AND n.key = 'referral_ask:' || r.referred_creator_id::text || ':' || q.id::text
    )
    AND NOT EXISTS (
      SELECT 1 FROM referral_voids v WHERE v.referred_creator_id = r.referred_creator_id
    )
  ORDER BY q.resolved_at, q.id
`;

/** Asks an inviter, and brings the case back to the founders, who wait for the answer. */
async function ask(
  tx: postgres.TransactionSql,
  { itemId, recruitId, referrerId }: InvitedPair & { itemId: string },
  { queue, words, requestId, now }: ReferralsToFollow,
): Promise<boolean> {
  // Whoever tells a streamer something holds them first (`tellCreator`, `voidReferral`).
  await tx`SELECT FROM creators WHERE id = ${referrerId} FOR NO KEY UPDATE`;
  await holdInvitation(tx, recruitId);
  const found = await referralCase(tx, recruitId);
  const [match] = found?.matches ?? [];
  // It was released or voided since, or somebody else is the inviter by now.
  if (!found || !match || found.result === 'passed' || found.referrerId !== referrerId)
    return false;
  const { matches, checkedAt } = found;
  const until = new Date(now.getTime() + NOTICE_DAYS.explain * 86_400_000);
  const { told } = await tellCreator(tx, queue, {
    ...{ creatorId: referrerId, key: askedKey(recruitId, itemId), requestId, now },
    notice: words.ask({ matches, since: checkedAt, until }),
  });
  if (!told) return false;
  await openQueueItem(tx, {
    ...{ kind: 'identity_check', subject: caseSubject(recruitId), now },
    evidence: {
      match,
      held_cents: await unpaidShares(tx, found),
      facts: await whoTheyAre(tx, found),
      asked_at: now.toISOString(),
    },
  });
  return true;
}

/** A pair whose inviter has not heard what a founder decided, and the key of the notice about it. */
interface Untold extends InvitedPair {
  key: string;
  /** What the two had in common, the strongest first. */
  matches: ReferralMatch[];
}

/**
 * Inviters whose shares a founder released after we had asked them (36.24): nobody is asked once they
 * are released. Whoever was not asked does not hear of it, since they never knew that anything was wrong.
 */
const releasedAfterAsking = (sql: postgres.Sql) => sql<Untold[]>`
  SELECT r.referrer_creator_id AS "referrerId", r.referred_creator_id AS "recruitId",
    'referral_released:' || asked.about AS key, last.matches
  FROM (
    SELECT DISTINCT ON (creator_id, split_part(key, ':', 2)) creator_id,
      split_part(key, ':', 2) AS recruit, substr(key, length('referral_ask:') + 1) AS about
    FROM account_notices WHERE starts_with(key, 'referral_ask:')
    ORDER BY creator_id, split_part(key, ':', 2), created_at DESC, id DESC
  ) asked
  JOIN referrals r ON r.referrer_creator_id = asked.creator_id
    AND r.referred_creator_id::text = asked.recruit
  JOIN LATERAL (
    SELECT result, matches, actor FROM referral_checks c
    WHERE c.referrer_creator_id = r.referrer_creator_id
      AND c.referred_creator_id = r.referred_creator_id
    ORDER BY created_at DESC, id DESC LIMIT 1
  ) last ON true
  WHERE last.result = 'passed' AND starts_with(last.actor, 'founder:')
    AND NOT EXISTS (
      SELECT 1 FROM account_notices told WHERE told.creator_id = asked.creator_id
        AND told.key = 'referral_released:' || asked.about
    )
    AND NOT EXISTS (
      SELECT 1 FROM referral_voids v WHERE v.referred_creator_id = r.referred_creator_id
    )
  ORDER BY r.referred_creator_id
`;

/** Inviters whose invitation a founder voided in the queue. On a streamer's page they hear at once. */
const voidedUntold = (sql: postgres.Sql) => sql<Untold[]>`
  SELECT r.referrer_creator_id AS "referrerId", r.referred_creator_id AS "recruitId",
    ${VOIDED_KEY} || r.referred_creator_id::text AS key, last.matches
  FROM referral_voids v
  JOIN referrals r ON r.referred_creator_id = v.referred_creator_id
  JOIN LATERAL (
    SELECT matches FROM referral_checks c
    WHERE c.referrer_creator_id = r.referrer_creator_id
      AND c.referred_creator_id = r.referred_creator_id AND c.result <> 'passed'
    ORDER BY created_at DESC, id DESC LIMIT 1
  ) last ON true
  WHERE NOT EXISTS (
    SELECT 1 FROM account_notices told WHERE told.creator_id = r.referrer_creator_id
      AND told.key = ${VOIDED_KEY} || r.referred_creator_id::text
  )
  ORDER BY r.referred_creator_id
`;

const tell = async (
  tx: postgres.TransactionSql,
  { referrerId, key }: Untold,
  { queue, requestId, now }: ReferralsToFollow,
  notice: ReturnType<CaseWords['released']>,
): Promise<boolean> =>
  (await tellCreator(tx, queue, { creatorId: referrerId, notice, key, requestId, now })).told;

/** The orders with a share, not paid yet, on an invitation that a founder has voided. */
const voidedShares = (sql: postgres.Sql) => sql<{ orderId: string }[]>`
  SELECT DISTINCT share.order_id AS "orderId"
  FROM referral_voids v
  JOIN ${sharesOf(sql)} ON commission.account_id = v.referred_creator_id
  WHERE ${leftOfShare(sql)} <> 0 ORDER BY share.order_id
`;
