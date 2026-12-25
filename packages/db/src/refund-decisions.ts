import type postgres from 'postgres';

import { DecisionRefused } from './decision-refused';
import { followOrder } from './order-state';
import type { OrderStatus } from './payments';
import type { refunds } from './schema/commerce';

/**
 * What becomes of a refund that a buyer asked for, once it is decided (plan 6.6, Refund Policy 8 and
 * 11): by our rules as the buyer confirms it, by a founder, or by the queue's own rule when nobody
 * has decided in three days. Rows only: `syncPayment` carries an approved one to Stripe.
 */

/** How it was approved (`refunds.path`). */
export type ApprovedBy = 'self_serve' | 'review' | 'auto_approved';

/** What is left of an order's sale to give back: none once the buyer has it, or their bank decided so. */
export async function leftOfSale(
  sql: postgres.Sql | postgres.TransactionSql,
  orderId: string,
): Promise<{ cents: bigint; taxCents: bigint }> {
  const [left] = await sql<{ cents: string; tax: string }[]>`
    SELECT o.total_cents - coalesce(sum(r.amount_cents), 0) AS cents,
           o.tax_cents - coalesce(sum(r.tax_cents), 0) AS tax
    FROM orders o LEFT JOIN refunds r ON r.order_id = o.id AND r.second_payment_id IS NULL
      AND r.status IN ('pending', 'succeeded')
    WHERE o.id = ${orderId} AND o.paid_at IS NOT NULL AND o.status NOT IN ('refunded', 'dispute_lost')
    GROUP BY o.id
  `;
  return { cents: BigInt(left?.cents ?? 0), taxCents: BigInt(left?.tax ?? 0) };
}

/**
 * Gives back all that is left of the sale that request `refundId` is about. The game leaves the
 * buyer's library in the same transaction, which holds the order from here on.
 *
 * When the buyer has their money already, since it went some other way in the meantime, there is
 * nothing to send and the request is closed. It refuses while the bank has the money of a disputed
 * payment, which would otherwise go back twice (Refund Policy 14.3).
 */
export async function approveRequest(
  tx: postgres.TransactionSql,
  refundId: string,
  { path, reason, now }: { path: ApprovedBy; reason: string | null; now: Date },
): Promise<{ orderId: string; cents: bigint }> {
  const { orderId, order, request } = await lockRequest(tx, refundId);
  if (request !== 'requested') return { orderId, cents: 0n };
  if (order === 'disputed') {
    throw new DecisionRefused(
      'The buyer’s bank has this money while it looks at their dispute. Wait for the bank, or decline the request.',
    );
  }
  const { cents, taxCents } = await leftOfSale(tx, orderId);
  if (cents <= 0n) {
    await tx`UPDATE refunds SET status = 'canceled', updated_at = ${now} WHERE id = ${refundId}`;
    return { orderId, cents: 0n };
  }
  await tx`
    UPDATE refunds SET status = 'pending', path = ${path}, updated_at = ${now},
      reason = coalesce(${reason}, reason), amount_cents = ${cents.toString()},
      tax_cents = ${taxCents.toString()}
    WHERE id = ${refundId}
  `;
  await followOrder(tx, orderId, now);
  // The ledger does not know yet (`settleOrder`).
  await tx`
    UPDATE orders SET unsettled_since = coalesce(unsettled_since, ${now}) WHERE id = ${orderId}
  `;
  return { orderId, cents };
}

/**
 * A founder says no, and `why` is what the buyer reads in the email about it (Refund Policy 8.7). It
 * refuses when the buyer has the money already: that request is closed by approving it.
 */
export async function declineRequest(
  tx: postgres.TransactionSql,
  refundId: string,
  why: string,
  now: Date,
): Promise<void> {
  const { orderId, order, request } = await lockRequest(tx, refundId);
  const given =
    request === 'requested'
      ? order !== 'disputed' && (await leftOfSale(tx, orderId)).cents <= 0n
      : request === 'pending' || request === 'succeeded';
  if (given) {
    throw new DecisionRefused(
      'The buyer has this money back already. Approve the request to close it; nothing is sent twice.',
    );
  }
  await tx`
    UPDATE refunds SET status = 'declined', reason = ${why}, updated_at = ${now}
    WHERE id = ${refundId} AND status = 'requested'
  `;
}

interface LockedRequest {
  orderId: string;
  order: OrderStatus;
  request: (typeof refunds.$inferSelect)['status'];
}

/** Holds the order that a request is about, as everything does that changes its money. */
async function lockRequest(tx: postgres.TransactionSql, refundId: string): Promise<LockedRequest> {
  const [order] = await tx<{ id: string; status: LockedRequest['order'] }[]>`
    SELECT o.id, o.status FROM orders o JOIN refunds r ON r.order_id = o.id
    WHERE r.id = ${refundId} FOR NO KEY UPDATE OF o
  `;
  // Read once the order is held: whoever held it before may have decided.
  const [request] = await tx<{ status: LockedRequest['request'] }[]>`
    SELECT status FROM refunds WHERE id = ${refundId}
  `;
  if (!order || !request) throw new DecisionRefused('This request is gone.');
  return { orderId: order.id, order: order.status, request: request.status };
}
