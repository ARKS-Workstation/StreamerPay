import type postgres from 'postgres';

import { moneyBack } from './refunds';

export interface FollowedOrder {
  /** All of the money goes back to the buyer, so the game is not in their library. */
  leaving: boolean;
  /** The buyer has their money again, and this is the first we hear of it. */
  refunded: boolean;
}

/**
 * Brings what a buyer has of an order to where the money of its sale is (plan 5.5, Refund Policy 11).
 * Their licence ends as soon as it is decided that all of it goes back, and with it every token that
 * the game holds: those are only good while the licence is. The order is refunded once the money is
 * there.
 *
 * In the caller's transaction, which holds the order. `syncPayment` calls it with everything it
 * hears; whoever approves a refund calls it too, so that the game goes as the refund is approved.
 */
export async function followOrder(
  tx: postgres.TransactionSql,
  orderId: string,
  now: Date,
): Promise<FollowedOrder> {
  const { leaving, backWith } = await moneyBack(tx, orderId);
  if (!leaving) return { leaving, refunded: false };
  await tx`
    UPDATE entitlements SET status = 'revoked', revoked_at = GREATEST(${now}, created_at)
    WHERE order_id = ${orderId} AND status <> 'revoked'
  `;
  if (backWith === null) return { leaving, refunded: false };
  const refunded = await tx`
    UPDATE orders SET status = 'refunded' WHERE id = ${orderId} AND status <> 'refunded'
  `;
  return { leaving, refunded: refunded.count > 0 };
}
