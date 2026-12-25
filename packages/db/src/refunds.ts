import {
  isUuid,
  type DisputeFacts,
  type NewRefund,
  type PaymentFacts,
  type RefundFacts,
} from '@sp/domain';
import { rhu } from '@sp/ledger';
import type postgres from 'postgres';

/**
 * Money that goes back to a buyer (plan 5.5, 6.4, 6.6, 13). A row in `refunds` says what was decided.
 * `syncPayment` carries it to Stripe and brings Stripe's answer back, so whoever decides on a refund
 * writes the row and nothing else. What the buyer keeps and what the ledger says follow from the rows.
 *
 * - `requested`: waits for a founder, or for more from the buyer.
 * - `pending`: decided. Stripe has it once `stripe_refund_id` is there.
 * - `succeeded`, `failed`, `canceled`: what became of it there. One that never went to Stripe ends as
 *   `canceled` too, when the money had gone some other way.
 * - `declined`: a founder said no.
 */

/** Why we give a payment back without being asked. */
export type AutomaticRefund =
  /** A card network says that the card was probably stolen (13, Refund Policy 13.3). */
  | 'fraud_warning'
  /** The buyer had paid for that game already (6.4, Refund Policy 13.1). */
  | 'paid_twice';

/** A payment, by the order that it was made for. */
export interface PaymentOfOrder {
  orderId: string;
  /** Null for the one that the order's sale is of; for any other, which row of `second_payments`. */
  secondPaymentId: string | null;
}

/** What can still go back of a payment, and the sales tax in it. None once the bank has the money. */
export interface LeftOfPayment {
  leftCents: bigint;
  leftTaxCents: bigint;
}

export interface FollowedRefunds extends LeftOfPayment {
  /** Whether a row is not what it was. */
  changed: boolean;
  /** Our IDs of the refunds that the buyer's card has got since the last time. */
  arrived: string[];
}

/** How a refund ends at Stripe. Until then it is on its way, whatever Stripe calls that. */
const ENDS = ['succeeded', 'failed', 'canceled'] as const;
const statusOf = ({ status }: RefundFacts) => ENDS.find((end) => end === status) ?? 'pending';

/** The bank took the money of a disputed payment, and has not given it back. */
const chargedBack = ({ transactions }: DisputeFacts) =>
  transactions.reduce((sum, { amount }) => sum + amount, 0n) < 0n;

/**
 * Brings our rows about the refunds of a payment to where Stripe says those are, in the caller's
 * transaction, which holds the order. One that nobody here asked for gets a row as well.
 *
 * Stripe does not say how much of a refund is sales tax. It is the same part of the tax as of the
 * total, counted over all that went back so far, so all of the tax is back with the last cent (5.5).
 */
export async function followRefunds(
  tx: postgres.TransactionSql,
  payment: PaymentOfOrder,
  { checkout, refunds, disputes }: PaymentFacts,
  now: Date,
): Promise<FollowedRefunds> {
  const { orderId, secondPaymentId } = payment;
  const { totalCents, taxCents } = checkout;
  if (!totalCents || taxCents === null) {
    throw new Error(`Stripe calls ${checkout.id} paid and does not say how much`);
  }
  const taxIn = (backCents: bigint) => rhu(backCents * taxCents, totalCents);

  let changed = false;
  const arrived: string[] = [];
  let back = 0n;
  const inOrder = [...refunds].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1),
  );
  for (const refund of inOrder) {
    const status = statusOf(refund);
    const stands = {
      stripe_refund_id: refund.id,
      status,
      amount_cents: refund.amountCents.toString(),
      tax_cents: (taxIn(back + refund.amountCents) - taxIn(back)).toString(),
    };
    if (status === 'pending' || status === 'succeeded') back += refund.amountCents;

    const asked = refund.refundId !== null && isUuid(refund.refundId) ? refund.refundId : null;
    const [row] = await tx<{ id: string; status: string }[]>`
      SELECT id, status FROM refunds WHERE order_id = ${orderId}
        AND (stripe_refund_id = ${refund.id} OR (stripe_refund_id IS NULL AND id = ${asked}::uuid))
    `;
    let id = row?.id ?? '';
    if (row) {
      const updated = await tx`
        UPDATE refunds SET ${tx(stands)}, updated_at = ${now}
        WHERE id = ${row.id} AND (stripe_refund_id, status, amount_cents, tax_cents) IS DISTINCT FROM
          (${stands.stripe_refund_id}::text, ${status}::text, ${stands.amount_cents}::bigint,
           ${stands.tax_cents}::bigint)
      `;
      changed ||= updated.count > 0;
    } else {
      const made = { path: 'external', created_at: refund.createdAt, updated_at: now };
      const [inserted] = await tx<{ id: string }[]>`
        INSERT INTO refunds ${tx({ order_id: orderId, second_payment_id: secondPaymentId, ...stands, ...made })}
        RETURNING id
      `;
      id = inserted?.id ?? '';
      changed = true;
    }
    if (status === 'succeeded' && row?.status !== status) arrived.push(id);
  }

  // What the bank took for a dispute is not ours to give back, and Stripe would refuse to.
  const left = disputes.some(chargedBack) ? 0n : totalCents - back;
  if (left <= 0n) {
    const dropped = await tx`
      UPDATE refunds SET status = 'canceled', updated_at = ${now}
      WHERE ${of(tx, payment)} AND status = 'pending' AND stripe_refund_id IS NULL
    `;
    changed ||= dropped.count > 0;
  }
  return { leftCents: left, leftTaxCents: taxCents - taxIn(back), changed, arrived };
}

/** Where the money of an order's sale is, by our rows about its refunds. */
export interface MoneyBack {
  /** All of it goes back to the buyer: somebody decided so, and nothing came in between. */
  leaving: boolean;
  /** The buyer has all of it again. This is the refund that made it all, by its ID at Stripe. */
  backWith: string | null;
}

/** Whether the money of an order's sale goes back to its buyer, and whether it has arrived. */
export async function moneyBack(tx: postgres.TransactionSql, orderId: string): Promise<MoneyBack> {
  const [money] = await tx<{ total: string | null; leaving: string; back: string }[]>`
    SELECT o.total_cents AS total,
      coalesce(sum(r.amount_cents) FILTER (WHERE r.status IN ('pending', 'succeeded')), 0) AS leaving,
      coalesce(sum(r.amount_cents) FILTER (WHERE r.status = 'succeeded'), 0) AS back
    FROM orders o LEFT JOIN refunds r ON r.order_id = o.id AND r.second_payment_id IS NULL
    WHERE o.id = ${orderId} GROUP BY o.id
  `;
  const total = BigInt(money?.total ?? 0);
  const all = (cents: string) => total > 0n && BigInt(cents) >= total;
  if (!money || !all(money.leaving)) return { leaving: false, backWith: null };
  if (!all(money.back)) return { leaving: true, backWith: null };
  const [last] = await tx<{ id: string }[]>`
    SELECT coalesce(stripe_refund_id, id::text) AS id FROM refunds
    WHERE order_id = ${orderId} AND second_payment_id IS NULL AND status = 'succeeded'
    ORDER BY created_at DESC, id DESC LIMIT 1
  `;
  return { leaving: true, backWith: last?.id ?? null };
}

/**
 * Decides to give back all that is left of a payment, without being asked, in the caller's
 * transaction, which holds the order. Once for each reason: when the bank cannot accept it, a founder
 * looks for another way. False when there was nothing to decide.
 */
export async function refundByItself(
  tx: postgres.TransactionSql,
  payment: PaymentOfOrder,
  { reason, left, now }: { reason: AutomaticRefund; left: LeftOfPayment; now: Date },
): Promise<boolean> {
  if (left.leftCents <= 0n) return false;
  const ours = await tx<{ id: string; status: string; tried: boolean | null }[]>`
    SELECT id, status, path = 'automatic' AND reason = ${reason} AS tried FROM refunds
    WHERE ${of(tx, payment)} AND path <> 'external'
  `;
  if (ours.some(({ status, tried }) => tried || ['pending', 'succeeded'].includes(status))) {
    return false;
  }
  const decided = {
    ...{ path: 'automatic', reason, status: 'pending', updated_at: now },
    amount_cents: left.leftCents.toString(),
    tax_cents: left.leftTaxCents.toString(),
  };
  // Whoever asked for a refund and waits for an answer gets it now.
  const asked = ours.find(({ status }) => status === 'requested');
  if (asked) await tx`UPDATE refunds SET ${tx(decided)} WHERE id = ${asked.id}`;
  else {
    const { orderId, secondPaymentId } = payment;
    const row = { order_id: orderId, second_payment_id: secondPaymentId, created_at: now };
    await tx`INSERT INTO refunds ${tx({ ...row, ...decided })}`;
  }
  return true;
}

/** The refund of a payment that was decided and that Stripe does not have yet. */
export async function refundToSend(
  tx: postgres.TransactionSql,
  payment: PaymentOfOrder,
  paymentIntentId: string,
): Promise<NewRefund | null> {
  const [row] = await tx<{ id: string; path: string; reason: string | null }[]>`
    SELECT id, path, reason FROM refunds
    WHERE ${of(tx, payment)} AND status = 'pending' AND stripe_refund_id IS NULL
  `;
  if (!row) return null;
  const byItself = row.reason === 'paid_twice' ? 'duplicate' : null;
  return {
    refundId: row.id,
    orderId: payment.orderId,
    paymentIntentId,
    reason: row.path === 'automatic' ? byItself : 'requested_by_customer',
  };
}

/** The refunds that were decided before `before` and that Stripe does not have, the oldest first. */
export async function unsentRefunds(
  sql: postgres.Sql,
  before: Date,
  limit: number,
): Promise<{ refundId: string; paymentIntentId: string }[]> {
  return sql<{ refundId: string; paymentIntentId: string }[]>`
    SELECT r.id AS "refundId",
      coalesce(r.second_payment_id, o.stripe_payment_intent_id) AS "paymentIntentId"
    FROM refunds r JOIN orders o ON o.id = r.order_id
    WHERE r.status = 'pending' AND r.stripe_refund_id IS NULL AND r.updated_at < ${before}
    ORDER BY r.updated_at LIMIT ${limit}
  `;
}

const of = (tx: postgres.TransactionSql, { orderId, secondPaymentId }: PaymentOfOrder) =>
  tx`order_id = ${orderId} AND second_payment_id IS NOT DISTINCT FROM ${secondPaymentId}`;
