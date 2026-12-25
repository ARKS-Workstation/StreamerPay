import { terms } from '@sp/config';
import {
  differentBuyers,
  nextPayoutDay,
  payoutDay,
  payoutPeriod,
  type BuyerTraits,
  type PayoutProgress,
} from '@sp/domain';
import type postgres from 'postgres';

import { simplifiedAddress } from './accounts';
import { lineStates } from './balances';
import { matchIsOpen } from './payee-record';
import { sharesAsOf, type ShownBalances } from './shown-money';

type Sql = postgres.Sql | postgres.TransactionSql;

const DAY_MS = 86_400_000;

/** A sale clears within weeks and is 30 days old soon after, so a later batch than these never comes. */
const BATCHES_AHEAD = 3;

/**
 * How far a streamer is from their next payout (plan 9.10), by the money that they may see. `shown`
 * is what `shownBalances` gave for the same moment, in the same transaction.
 */
export async function payoutProgress(
  sql: Sql,
  { creatorId, now, shown }: { creatorId: string; now: Date; shown: ShownBalances },
): Promise<PayoutProgress> {
  const asOf = await sharesAsOf(sql, creatorId, now);
  const { lines } = await lineStates(sql, creatorId, now, { shares: { asOf } });

  // What is on hold does not count: it may not come.
  const sales = await sql<(BuyerTraits & { own: boolean; paidAt: Date })[]>`
    WITH ${lines}
    SELECT o.buyer_user_id AS "accountId", ${simplifiedAddress(sql, 'u')} AS email,
      o.card_fingerprint AS "cardFingerprint", o.device_id AS "deviceHash",
      l.line = 'commission' AS own, o.paid_at AS "paidAt"
    FROM line_states l JOIN orders o ON o.id = l.order_id JOIN users u ON u.id = o.buyer_user_id
    WHERE l.line IN ('commission', 'referral') AND l.state IN ('pending', 'reserved', 'cleared')
    ORDER BY o.paid_at
  `;
  const [sells] = await sql<{ title: string; sales: number; cents: string }[]>`
    WITH ${lines}
    SELECT g.title, count(*)::int AS sales, sum(l.amount_cents)::text AS cents
    FROM line_states l JOIN orders o ON o.id = l.order_id JOIN games g ON g.id = o.game_id
    WHERE l.line = 'commission' AND l.state <> 'reversed'
    GROUP BY g.id ORDER BY count(*) DESC, max(o.paid_at) DESC LIMIT 1
  `;
  const [payout] = await sql<
    {
      onHold: boolean;
      payTo: PayoutProgress['payTo'] | null;
      newest: string | null;
      inDraft: string | null;
    }[]
  >`
    WITH ${lines}
    SELECT EXISTS (SELECT FROM holds WHERE order_id IS NULL AND ledger_entry_id IS NULL) AS "onHold",
      (
        SELECT CASE WHEN needs_update_at IS NOT NULL THEN 'sent back'
                    WHEN verified_at IS NULL OR sanctions_checked_at IS NULL
                      OR ${matchIsOpen(sql, sql`${creatorId}::uuid`)} THEN 'being checked'
                    ELSE 'their bank' END
        FROM payout_profiles WHERE creator_id = ${creatorId} ORDER BY version DESC LIMIT 1
      ) AS "payTo",
      (SELECT max(period)::text FROM payout_batches WHERE created_at <= ${now}) AS newest,
      (
        SELECT b.period::text FROM payouts p JOIN payout_batches b ON b.id = p.batch_id
        WHERE p.creator_id = ${creatorId} AND p.status = 'included' AND b.status = 'draft'
      ) AS "inDraft"
  `;

  const first = shown.firstPayout;
  const minimumCents = BigInt(first ? terms.first_payout_min_cents : terms.payout_min_cents);
  const clearedCents = shown.clearedCents + shown.reservedCents;
  const { pendingCents } = shown;
  const onHold = payout?.onHold ?? false;
  const nextBatch = nextPayoutDay(now, payout?.newest ?? undefined);

  /** The first batch that has enough of theirs, if everything stays as it is. */
  const batchThatPays = async (): Promise<Date | null> => {
    if (payout?.inDraft) return payoutDay(payout.inDraft);
    if (onHold || clearedCents + pendingCents < minimumCents) return null;
    let day = nextBatch;
    for (let ahead = 0; ahead < BATCHES_AHEAD; ahead += 1) {
      const at = day > now ? day : now;
      const then = await lineStates(sql, creatorId, at, { shares: { asOf, ahead: true } });
      const [cleared] = await sql<{ cents: string }[]>`
        WITH ${then.lines}
        SELECT coalesce(sum(amount_cents), 0)::text AS cents FROM line_states WHERE state = 'cleared'
      `;
      if (BigInt(cleared?.cents ?? '0') >= minimumCents) return day;
      day = nextPayoutDay(day, payoutPeriod(day));
    }
    return null;
  };

  // The day of a sale that they only have a share in is not theirs to know.
  const oldest = sales.find(({ own }) => own);
  const oldEnoughOn = oldest
    ? new Date(oldest.paidAt.getTime() + terms.first_payout_min_age_days * DAY_MS)
    : now;
  return {
    ...{ minimumCents, clearedCents, pendingCents, nextBatch, onHold },
    sells: sells ? { ...sells, cents: BigInt(sells.cents) } : null,
    first: first && {
      buyers: differentBuyers(sales, terms.first_payout_min_buyers),
      byHand: first.byHand,
      oldEnoughOn: oldEnoughOn > now ? oldEnoughOn : null,
    },
    batch: await batchThatPays(),
    payTo: payout?.payTo ?? 'nowhere',
  };
}
