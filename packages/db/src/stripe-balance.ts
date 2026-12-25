import {
  balanceSubject,
  cardFeeCents,
  PAYMENT_CURRENCY,
  usCents,
  type BalanceSubject,
  type BalanceTransactionFacts,
} from '@sp/domain';
import type postgres from 'postgres';

import type { EvidenceRow, QueueEvidence } from './queue-kinds';

/**
 * What moved on our balance at Stripe (plan 5.7; migration 0211): each movement once, as Stripe
 * lists it, and which of them have nothing on our side, or the reverse. Nothing here changes an
 * order: an order follows what Stripe says of its payment (`payments.ts`), and this is the other way
 * to look at the same money.
 */

const DAY_MS = 86_400_000;

/**
 * In US cents, where that can be said: a payout in the account's own currency has no rate that leads
 * back. Neither may anything else that comes without one keep all the others from being read.
 */
function inCents(transaction: BalanceTransactionFacts, subject: BalanceSubject) {
  if (transaction.currency !== PAYMENT_CURRENCY && transaction.exchangeRate === null) {
    return { cents: null, card_fee_cents: null };
  }
  const fee = subject === 'payment' ? cardFeeCents(transaction) : null;
  return {
    cents: usCents(transaction, transaction.amount).toString(),
    card_fee_cents: fee === null ? null : fee.toString(),
  };
}

/** Stores movements that are not stored yet, and says how many that were. They never change. */
export async function storeBalanceTransactions(
  sql: postgres.Sql,
  transactions: readonly BalanceTransactionFacts[],
  now: Date,
): Promise<number> {
  if (transactions.length === 0) return 0;
  const rows = transactions.map((one) => {
    const subject = balanceSubject(one);
    return {
      ...{ id: one.id, type: one.type, reporting_category: one.reportingCategory, subject },
      ...{ source_id: one.sourceId, currency: one.currency, exchange_rate: one.exchangeRate },
      ...{ amount: one.amount.toString(), fee: one.fee.toString(), net: one.net.toString() },
      ...inCents(one, subject),
      ...{ created_at: one.createdAt, stored_at: now },
    };
  });
  const stored = await sql`
    INSERT INTO stripe_balance_transactions ${sql(rows)} ON CONFLICT (id) DO NOTHING
  `;
  return stored.count;
}

/** Everything on the balance from before this is stored; null when it was never read to its end. */
export async function balanceReadTo(sql: postgres.Sql): Promise<Date | null> {
  const [state] = await sql<{ to: Date }[]>`SELECT read_to AS to FROM stripe_balance_reads`;
  return state?.to ?? null;
}

/** Notes that a reading came to its end: only then is nothing missing from before `to`. */
export async function noteBalanceRead(sql: postgres.Sql, to: Date, now: Date): Promise<void> {
  await sql`
    INSERT INTO stripe_balance_reads (read_to, finished_at) VALUES (${to}, ${now})
    ON CONFLICT (id) DO UPDATE SET
      read_to = greatest(stripe_balance_reads.read_to, excluded.read_to),
      finished_at = excluded.finished_at
  `;
}

/** A payment on our balance that no order and no second payment names. */
export interface UnheardPayment {
  chargeId: string;
  /** What an item about it in the founder queue would be about. */
  subject: string;
}

/**
 * Payments that Stripe's list of movements has and our books have not, the oldest first. Stripe's
 * message about one never came, or is on its way, or nobody could handle it; or it is no payment of our
 * checkout. Nothing that a founder has seen already.
 */
export async function unheardPayments(sql: postgres.Sql, limit: number): Promise<UnheardPayment[]> {
  return sql<UnheardPayment[]>`
    SELECT t.source_id AS "chargeId", 'stripe:' || t.id AS subject
    FROM stripe_balance_transactions t
    WHERE t.subject = 'payment' AND t.source_id IS NOT NULL
      AND NOT EXISTS (SELECT FROM orders WHERE stripe_charge_id = t.source_id)
      AND NOT EXISTS (SELECT FROM second_payments WHERE charge_id = t.source_id)
      AND NOT EXISTS (
        SELECT FROM founder_queue_items q
        WHERE q.kind = 'reconciliation' AND q.subject = 'stripe:' || t.id
      )
    ORDER BY t.created_at, t.id LIMIT ${limit}
  `;
}

/** Something that one side has and the other has not, as the founder queue takes it. */
export interface Unmatched {
  subject: string;
  evidence: QueueEvidence['reconciliation'];
}

const THEIRS: Readonly<Record<Exclude<BalanceSubject, 'account'>, string>> = {
  payment: 'A payment at Stripe belongs to no order.',
  refund: 'A refund at Stripe is not in our books.',
  dispute: 'A dispute at Stripe is not in our books.',
  unknown: 'Stripe moved money, and nothing says what for.',
};

const OURS = {
  order: 'The payment of an order is not on our balance at Stripe.',
  second: 'A second payment for an order is not on our balance at Stripe.',
  refund: 'A refund is not on our balance at Stripe.',
  dispute: 'The money of a dispute is not on our balance at Stripe.',
} as const;

/**
 * What does not match, a day after it happened, since either side can be a little late: a payment,
 * refund or dispute at Stripe that no row of ours names, and rows of ours that name one that Stripe
 * has not. Nothing that is in the founder queue already, or was decided there.
 */
export async function unmatchedMoney(
  sql: postgres.Sql,
  { readTo, limit }: { readTo: Date; limit: number },
): Promise<Unmatched[]> {
  const before = new Date(readTo.getTime() - DAY_MS);
  const notYetSeen = (subject: postgres.Fragment) => sql`
    NOT EXISTS (
      SELECT FROM founder_queue_items q WHERE q.kind = 'reconciliation' AND q.subject = ${subject}
    )
  `;
  const theirs = await sql<
    {
      id: string;
      about: Exclude<BalanceSubject, 'account'>;
      type: string;
      source: string | null;
      cents: string | null;
      amount: string;
      currency: string;
      at: Date;
    }[]
  >`
    SELECT t.id, t.subject AS about, t.type, t.source_id AS source, t.cents, t.amount, t.currency,
           t.created_at AS at
    FROM stripe_balance_transactions t
    WHERE t.subject <> 'account' AND t.created_at < ${before} AND NOT EXISTS (
      SELECT FROM orders WHERE t.subject = 'payment' AND stripe_charge_id = t.source_id
      UNION ALL
      SELECT FROM second_payments WHERE t.subject = 'payment' AND charge_id = t.source_id
      UNION ALL
      SELECT FROM refunds WHERE t.subject = 'refund' AND stripe_refund_id = t.source_id
      UNION ALL
      SELECT FROM disputes WHERE t.subject = 'dispute' AND stripe_dispute_id = t.source_id
    ) AND ${notYetSeen(sql`'stripe:' || t.id`)}
    ORDER BY t.created_at, t.id LIMIT ${limit}
  `;
  // A refund without Stripe's number was paid back some other way (`paid_another_way`).
  const ours = await sql<
    {
      subject: string;
      what: keyof typeof OURS;
      order: string;
      id: string;
      cents: string;
      at: Date;
    }[]
  >`
    WITH ours AS (
      SELECT 'order:' || id AS subject, 'order' AS what, id AS "order", stripe_charge_id AS id,
             total_cents AS cents, paid_at AS at
      FROM orders WHERE stripe_charge_id IS NOT NULL AND paid_at IS NOT NULL
      UNION ALL
      SELECT 'stripe:' || charge_id, 'second', order_id, charge_id, total_cents, paid_at
      FROM second_payments
      UNION ALL
      SELECT 'refund:' || id, 'refund', order_id, stripe_refund_id, -amount_cents, updated_at
      FROM refunds WHERE status = 'succeeded' AND stripe_refund_id IS NOT NULL
      UNION ALL
      SELECT 'dispute:' || id, 'dispute', order_id, stripe_dispute_id, -taken_cents, updated_at
      FROM disputes WHERE taken_cents > 0
    )
    SELECT ours.* FROM ours
    WHERE ours.at < ${before}
      AND NOT EXISTS (SELECT FROM stripe_balance_transactions t WHERE t.source_id = ours.id)
      AND ${notYetSeen(sql`ours.subject`)}
    ORDER BY ours.at, ours.subject LIMIT ${limit}
  `;
  const row = (label: string, value: EvidenceRow['value']): EvidenceRow => ({ label, value });
  return [
    ...theirs.map(({ id, about, type, source, cents, amount, currency, at }): Unmatched => ({
      subject: `stripe:${id}`,
      evidence: {
        side: 'stripe',
        summary: THEIRS[about],
        facts: [
          row('Stripe’s number', { code: id }),
          row('Stripe calls it', { text: type }),
          ...(source === null ? [] : [row('It belongs to', { code: source })]),
          cents === null
            ? row('Amount', { text: `${amount} in the smallest unit of ${currency.toUpperCase()}` })
            : row('Amount', { cents: Number(cents) }),
          row('When', { at: at.toISOString() }),
        ],
      },
    })),
    ...ours.map(({ subject, what, order, id, cents, at }): Unmatched => ({
      subject,
      evidence: {
        side: 'platform',
        summary: OURS[what],
        facts: [
          row('Order', { code: order }),
          row('Stripe’s number', { code: id }),
          row('Amount', { cents: Number(cents) }),
          row('When', { at: at.toISOString() }),
        ],
      },
    })),
  ];
}

/**
 * Whether something that did not match has its other side by now, for a founder who opens it: a
 * movement by Stripe's number, an order, refund or dispute by ours, or a second payment by its
 * charge.
 */
export async function matchedByNow(sql: postgres.Sql, id: string): Promise<boolean> {
  const [row] = await sql<{ matched: boolean }[]>`
    WITH named AS (
      SELECT stripe_charge_id AS source, id::text AS id FROM orders
      UNION ALL SELECT charge_id, charge_id FROM second_payments
      UNION ALL SELECT stripe_refund_id, id::text FROM refunds
      UNION ALL SELECT stripe_dispute_id, id::text FROM disputes
    )
    SELECT EXISTS (
      SELECT FROM named
      JOIN stripe_balance_transactions t ON t.source_id = named.source AND t.subject <> 'unknown'
      WHERE named.id = ${id} OR t.id = ${id}
    ) AS matched
  `;
  return row?.matched ?? false;
}
