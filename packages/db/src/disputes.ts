import { PAYMENT_CURRENCY, takenCents, usCents, type DisputeFacts } from '@sp/domain';
import type postgres from 'postgres';

import { insertEntryGroup, unusedKey, type NewLedgerLine } from './ledger';
import type { PaymentOfOrder } from './refunds';

/**
 * Payments that a buyer disputes at their bank (plan 5.5, 6.7, Refund Policy 14). A row in `disputes`
 * says where Stripe says it stands and what the bank has of the money; what the buyer keeps, and what
 * the ledger says, follow from the rows.
 */

/** Stripe's words for a bank that only asks. No money moves for that (`warning_closed` ends it). */
export const INQUIRIES = ['warning_needs_response', 'warning_under_review', 'warning_closed'];

/** Those for a dispute that is decided, or that was dealt with before it became one (`prevented`). */
export const DECIDED = ['won', 'lost', 'prevented'];

/** How it ended: a prevented one costs us the money like a lost one, once the bank has it. */
const outcomeOf = (status: string, taken: bigint): 'won' | 'lost' | null =>
  status === 'won'
    ? 'won'
    : status === 'lost' || (status === 'prevented' && taken > 0n)
      ? 'lost'
      : null;

/**
 * Brings our rows about the disputes of a payment to where Stripe says those are, in the caller's
 * transaction, which holds the order. Whether anything is not what it was.
 */
export async function followDisputes(
  tx: postgres.TransactionSql,
  { orderId, secondPaymentId }: PaymentOfOrder,
  disputes: readonly DisputeFacts[],
  now: Date,
): Promise<boolean> {
  let changed = false;
  for (const dispute of disputes) {
    const { id, status, amountCents, transactions } = dispute;
    if (dispute.currency !== PAYMENT_CURRENCY) {
      throw new Error(`${id} is in another currency than our prices are in`);
    }
    const taken = takenCents(dispute);
    const fees = transactions.map((transaction) => usCents(transaction, transaction.fee));
    // A fee without any money moving is the one that Stripe takes for an answer (6.7).
    const forAnswer = transactions.filter(({ amount, fee }) => amount === 0n && fee > 0n);
    const sum = (amounts: bigint[]) => amounts.reduce((total, amount) => total + amount, 0n);
    const stands = {
      status,
      amount_cents: amountCents.toString(),
      taken_cents: taken.toString(),
      fee_cents: sum(fees.filter((fee) => fee > 0n)).toString(),
      fee_returned_cents: (-sum(fees.filter((fee) => fee < 0n))).toString(),
      counter_fee_cents: sum(forAnswer.map((one) => usCents(one, one.fee))).toString(),
      outcome: outcomeOf(status, taken),
      reason: dispute.reason || null,
      answer_by: dispute.answerBy,
    };
    const about = { order_id: orderId, second_payment_id: secondPaymentId, stripe_dispute_id: id };
    const written = await tx`
      INSERT INTO disputes
        ${tx({ ...about, ...stands, created_at: dispute.createdAt, updated_at: now })}
      ON CONFLICT (stripe_dispute_id) DO UPDATE SET ${tx(stands)}, updated_at = ${now}
      WHERE (disputes.status, disputes.amount_cents, disputes.taken_cents, disputes.fee_cents,
             disputes.fee_returned_cents, disputes.counter_fee_cents, disputes.reason,
             disputes.answer_by)
        IS DISTINCT FROM (excluded.status, excluded.amount_cents, excluded.taken_cents,
          excluded.fee_cents, excluded.fee_returned_cents, excluded.counter_fee_cents,
          excluded.reason, excluded.answer_by)
    `;
    changed ||= written.count > 0;
  }
  return changed;
}

/**
 * What Stripe took for a dispute, and gave back, that the ledger does not have yet: costs of the
 * company, which never touch anybody else (AT-15).
 */
export async function unpostedFees(
  tx: postgres.TransactionSql,
  orderId: string,
  stripeDisputeId: string,
  now: Date,
): Promise<NewLedgerLine[]> {
  const [due] = await tx<{ taken: string; returned: string }[]>`
    SELECT coalesce(d.fee_cents, 0) - coalesce((
        SELECT -sum(e.amount_cents) FROM ledger_entries e
        JOIN ledger_entry_groups g ON g.id = e.entry_group_id
        WHERE g.order_id = d.order_id AND e.line = 'dispute_fee'
          AND starts_with(g.idempotency_key, 'dispute:' || d.stripe_dispute_id || ':')
      ), 0) AS taken,
      d.fee_returned_cents - coalesce((
        SELECT sum(e.amount_cents) FROM ledger_entries e
        JOIN ledger_entry_groups g ON g.id = e.entry_group_id
        WHERE g.order_id = d.order_id AND e.line = 'dispute_fee_returned'
          AND starts_with(g.idempotency_key, 'dispute:' || d.stripe_dispute_id || ':')
      ), 0) AS returned
    FROM disputes d WHERE d.order_id = ${orderId} AND d.stripe_dispute_id = ${stripeDisputeId}
  `;
  const company = { accountType: 'company_cost', availableAt: now } as const;
  const [taken, returned] = [BigInt(due?.taken ?? 0), BigInt(due?.returned ?? 0)];
  return [
    ...(taken > 0n ? [{ ...company, line: 'dispute_fee' as const, amountCents: -taken }] : []),
    ...(returned > 0n
      ? [{ ...company, line: 'dispute_fee_returned' as const, amountCents: returned }]
      : []),
  ];
}

/**
 * Posts what is left of the disputes' fees of an order once its sale is where it should be: for a
 * dispute that moved nothing, since the buyer had their money already, or since it was about a second
 * payment. In the caller's transaction, which holds the order. `sale` says whether to look at those
 * about the sale's own payment too.
 */
export async function postDisputeFees(
  tx: postgres.TransactionSql,
  { orderId, sale, now }: { orderId: string; sale: boolean; now: Date },
): Promise<void> {
  const disputes = await tx<{ id: string }[]>`
    SELECT stripe_dispute_id AS id FROM disputes
    WHERE order_id = ${orderId} AND (${sale} OR second_payment_id IS NOT NULL)
    ORDER BY created_at, id
  `;
  for (const { id } of disputes) {
    const lines = await unpostedFees(tx, orderId, id, now);
    if (lines.length === 0) continue;
    const key = await unusedKey(tx, `dispute:${id}:fee`);
    await insertEntryGroup(tx, { key, kind: 'cost', orderId, lines });
  }
}
