import {
  LEDGER_AMOUNTS,
  nextDay,
  startOfDay,
  type DayRange,
  type LedgerAmount,
  type LedgerAmounts,
  type LedgerRow,
  type LedgerTotal,
} from '@sp/domain';
import type postgres from 'postgres';

import { enteredAnew } from './ledger';

/**
 * The ledger for the accountant (plan 5.7): everything that happened to money over some days, and what it
 * comes to. A sale counts on the day it was paid, any other posting on the day it was made, and a refund
 * or a dispute on the day that Stripe moved the money. None of those ever changes, so the file of a month
 * that is over stays the same, whenever it is made: from the day that Stripe was read past its end.
 */

/** Of a posting `p`: what it put on each kind of account. */
const postedBy = (sql: postgres.Sql) => sql`
  SELECT
    -- A line that takes another back, or puts it back, counts as what it is about.
    coalesce(sum(e.amount_cents) FILTER (
      WHERE e.account_type = 'creator' AND about.line NOT IN ('boost', 'referral')), 0) AS commission,
    coalesce(sum(e.amount_cents) FILTER (
      WHERE e.account_type = 'creator' AND about.line = 'boost'), 0) AS boosts,
    coalesce(sum(e.amount_cents) FILTER (
      WHERE e.account_type = 'creator' AND about.line = 'referral'), 0) AS referrals,
    coalesce(sum(e.amount_cents) FILTER (WHERE e.account_type = 'publisher'), 0) AS publisher,
    coalesce(sum(e.amount_cents) FILTER (WHERE e.account_type = 'platform'), 0) AS platform,
    coalesce(sum(e.amount_cents) FILTER (WHERE e.account_type = 'company_cost'), 0) AS costs
  FROM ledger_entries e
  LEFT JOIN ledger_entries taken ON taken.id = e.reverses_entry_id
  LEFT JOIN ledger_entries first ON first.id = taken.reverses_entry_id
  CROSS JOIN LATERAL (SELECT coalesce(first.line, taken.line, e.line) AS line) about
  WHERE e.entry_group_id = p.id
`;

/**
 * Everything that happened from `start` until before `end`: a row for each payment (a sale with who
 * earned what), each other posting, and each refund or dispute that moved money.
 */
const happened = (sql: postgres.Sql, start: Date, end: Date) => sql`
  SELECT o.paid_at AS at, 'Sale' AS what, o.id AS "order", o.stripe_payment_intent_id AS reference,
    o.total_cents AS charged, o.tax_cents AS tax, coalesce(o.fee_cents, 0) AS "cardFees",
    0::bigint AS refunds, 0::bigint AS disputes, coalesce(posted.commission, 0) AS commission,
    coalesce(posted.boosts, 0) AS boosts, coalesce(posted.referrals, 0) AS referrals,
    coalesce(posted.publisher, 0) AS publisher, coalesce(posted.platform, 0) AS platform,
    coalesce(posted.costs, 0) AS costs
  FROM orders o
  LEFT JOIN ledger_entry_groups p ON p.order_id = o.id AND p.kind = 'sale'
  LEFT JOIN LATERAL (${postedBy(sql)}) posted ON true
  -- A free copy moved no money.
  WHERE o.paid_at >= ${start} AND o.paid_at < ${end} AND o.total_cents > 0

  UNION ALL
  SELECT s.paid_at, 'Second payment', s.order_id, s.payment_intent_id, s.total_cents, s.tax_cents,
    coalesce(s.fee_cents, 0), 0, 0, 0, 0, 0, 0, 0, 0
  FROM second_payments s WHERE s.paid_at >= ${start} AND s.paid_at < ${end}

  UNION ALL
  SELECT p.created_at, CASE WHEN ${enteredAnew(sql, 'p')} THEN 'Sale put back and taken back again'
      ELSE CASE p.kind
      WHEN 'boost' THEN 'Launch boost'
      WHEN 'refund' THEN 'Sale taken back: refund'
      WHEN 'refund_failed' THEN 'Sale put back: refund failed'
      WHEN 'dispute_withdrawn' THEN 'Sale taken back: dispute'
      WHEN 'dispute_reinstated' THEN 'Sale put back: dispute won'
      WHEN 'void' THEN 'Invitation voided'
      WHEN 'reattribution' THEN 'Streamer’s own purchase'
      WHEN 'correction' THEN 'Sale corrected by a founder'
      WHEN 'cost' THEN 'Company cost'
      ELSE replace(p.kind, '_', ' ') END
    END, p.order_id, p.idempotency_key, 0, 0, 0, 0, 0, posted.commission, posted.boosts,
    posted.referrals, posted.publisher, posted.platform, posted.costs
  FROM ledger_entry_groups p CROSS JOIN LATERAL (${postedBy(sql)}) posted
  WHERE p.kind <> 'sale' AND p.created_at >= ${start} AND p.created_at < ${end}

  UNION ALL
  SELECT t.created_at, CASE
      WHEN t.subject = 'refund' THEN CASE WHEN t.amount < 0 THEN 'Refund' ELSE 'Refund came back' END
      ELSE CASE WHEN t.amount < 0 THEN 'Dispute' ELSE 'Dispute: money back' END
    END, coalesce(r.order_id, d.order_id), t.source_id, 0,
    -- The part of the sales tax that went back with a refund, or came to us again.
    coalesce(sign(t.amount)::bigint * r.tax_cents, 0), 0,
    CASE t.subject WHEN 'refund' THEN moved.cents ELSE 0 END,
    CASE t.subject WHEN 'dispute' THEN moved.cents ELSE 0 END, 0, 0, 0, 0, 0, 0
  FROM stripe_balance_transactions t
  LEFT JOIN refunds r ON t.subject = 'refund' AND r.stripe_refund_id = t.source_id
  LEFT JOIN disputes d ON t.subject = 'dispute' AND d.stripe_dispute_id = t.source_id
  CROSS JOIN LATERAL (
    -- Stripe does not always say what another currency was in dollars. Our own row does.
    SELECT coalesce(t.cents, sign(t.amount)::bigint * coalesce(r.amount_cents, d.amount_cents), 0) AS cents
  ) moved
  WHERE t.subject IN ('refund', 'dispute') AND t.amount <> 0
    AND t.created_at >= ${start} AND t.created_at < ${end}

  UNION ALL
  -- Paid back some other way than by Stripe (Refund Policy 9.6).
  SELECT r.created_at, 'Refund by hand', r.order_id, r.id::text, 0, -coalesce(r.tax_cents, 0), 0,
    -r.amount_cents, 0, 0, 0, 0, 0, 0, 0
  FROM refunds r
  WHERE r.status = 'succeeded' AND r.stripe_refund_id IS NULL
    AND r.created_at >= ${start} AND r.created_at < ${end}
`;

type AmountTexts = Record<LedgerAmount, string>;
const amountsOf = (row: AmountTexts): LedgerAmounts =>
  Object.fromEntries(
    LEDGER_AMOUNTS.map(([amount]) => [amount, BigInt(row[amount])] as const),
  ) as Record<LedgerAmount, bigint>;

/** What belongs to no publisher's game: a fee of our own bank, or money that we cannot place. */
export const NO_PUBLISHER = 'No game';
/** The last line: the platform with everything on it. */
export const WHOLE_PLATFORM = 'Whole platform';

const boundsOf = ({ from, to }: DayRange): { start: Date; end: Date } => {
  const [start, last] = [startOfDay(from), startOfDay(to)];
  if (!start || !last || last < start) throw new RangeError('no range of days');
  return { start, end: nextDay(last) };
};

/**
 * What some days came to, for each publisher whose games had anything, by name, and for the whole platform
 * at the end.
 */
export async function ledgerTotals(sql: postgres.Sql, range: DayRange): Promise<LedgerTotal[]> {
  const { start, end } = boundsOf(range);
  const sums = LEDGER_AMOUNTS.map(
    ([amount]) => sql`, sum(h.${sql(amount)})::text AS ${sql(amount)}`,
  );
  const rows = await sql<(AmountTexts & { publisherName: string | null })[]>`
    SELECT b.name AS "publisherName" ${sums}
    FROM (${happened(sql, start, end)}) h
    LEFT JOIN orders o ON o.id = h.order
    LEFT JOIN games g ON g.id = o.game_id
    LEFT JOIN publishers b ON b.id = g.publisher_id
    GROUP BY b.id, b.name ORDER BY b.name NULLS LAST
  `;
  const totals = rows.map((row) => ({
    publisher: row.publisherName ?? NO_PUBLISHER,
    amounts: amountsOf(row),
  }));
  const all = LEDGER_AMOUNTS.map(
    ([amount]) => [amount, totals.reduce((sum, { amounts }) => sum + amounts[amount], 0n)] as const,
  );
  return [
    ...totals,
    { publisher: WHOLE_PLATFORM, amounts: Object.fromEntries(all) as Record<LedgerAmount, bigint> },
  ];
}

interface DayRow extends Pick<LedgerRow, 'at' | 'what' | 'orderId' | 'reference' | 'game'> {
  publisherName: string | null;
}

/**
 * Everything that happened over some days, the oldest first, a day at a time: whoever writes it to a file
 * holds a day of it in memory, and no connection while the file is slow to leave.
 */
export async function* ledgerRows(sql: postgres.Sql, range: DayRange): AsyncGenerator<LedgerRow[]> {
  const { start, end } = boundsOf(range);
  for (let day = start; day < end; day = nextDay(day)) {
    const rows = await sql<(DayRow & AmountTexts)[]>`
      SELECT h.*, h.order AS "orderId", b.name AS "publisherName", g.title AS game
      FROM (${happened(sql, day, nextDay(day))}) h
      LEFT JOIN orders o ON o.id = h.order
      LEFT JOIN games g ON g.id = o.game_id
      LEFT JOIN publishers b ON b.id = g.publisher_id
      ORDER BY h.at, h.what, h.reference
    `;
    yield rows.map((row) => ({
      ...{ at: row.at, what: row.what, orderId: row.orderId, reference: row.reference },
      ...{ game: row.game, publisher: row.publisherName },
      amounts: amountsOf(row),
    }));
  }
}
