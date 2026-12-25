import type postgres from 'postgres';

import { saleMoney } from './refunds';

/** What following the money did to an order. */
export interface FollowedOrder {
  /** The buyer has the game, and it came with this order. */
  hasGame: boolean;
  change:
    /** The buyer has their money again, and this is the first we hear of it. */
    | 'refunded'
    /** The money did not go back after all, and the game is in their library again. */
    | 'restored'
    | null;
  /** Payment pages that nobody should pay on any more, since the buyer has the game. */
  pages: string[];
}

/** Where refunds bring an order, and from where they bring it back. */
const BY_REFUNDS = new Set(['paid', 'partially_refunded', 'refunded']);

/**
 * Brings what a buyer has of an order to where the money of its sale is (plan 5.5, Refund Policy 9.6
 * and 11). Their licence ends as soon as it is decided that all of it goes back, and with it every
 * token that the game holds: those are only good while the licence is. The order is refunded once the
 * money is there. When the bank cannot accept it, they have the game again, tokens and all.
 *
 * In the caller's transaction, which holds the order. `syncPayment` calls it with everything it
 * hears; whoever approves a refund calls it too, so that the game goes as the refund is approved.
 */
export async function followOrder(
  tx: postgres.TransactionSql,
  orderId: string,
  now: Date,
): Promise<FollowedOrder> {
  const [order] = await tx<
    {
      status: string;
      licence: string | null;
      deleted: boolean;
      buyerId: string;
      gameId: string;
    }[]
  >`
    SELECT o.status, e.status AS licence, u.deleted_at IS NOT NULL AS deleted,
      o.buyer_user_id AS "buyerId", o.game_id AS "gameId"
    FROM orders o JOIN users u ON u.id = o.buyer_user_id
    LEFT JOIN entitlements e ON e.order_id = o.id
    WHERE o.id = ${orderId} AND o.paid_at IS NOT NULL
  `;
  if (!order) return { hasGame: false, change: null, pages: [] };
  const { state, refunds } = await saleMoney(tx, orderId);

  if (state === 'leaving' || state === 'back') {
    await tx`
      UPDATE entitlements SET status = 'revoked', revoked_at = GREATEST(${now}, created_at)
      WHERE order_id = ${orderId} AND status <> 'revoked'
    `;
    if (state === 'leaving' || order.status === 'refunded') {
      return { hasGame: false, change: null, pages: [] };
    }
    await tx`UPDATE orders SET status = 'refunded' WHERE id = ${orderId}`;
    return { hasGame: false, change: 'refunded', pages: [] };
  }

  const status = refunds.some(({ arrived }) => arrived) ? 'partially_refunded' : 'paid';
  const lacksGame = order.licence === 'revoked' && !order.deleted;
  if ((order.status === status && !lacksGame) || !BY_REFUNDS.has(order.status)) {
    return { hasGame: order.licence === 'active', change: null, pages: [] };
  }
  // They may have bought it again since. One order at a time has the game, and one is open.
  const [newer] = await tx<{ id: string; status: string; page: string | null }[]>`
    SELECT id, status, stripe_checkout_session_id AS page FROM orders
    WHERE buyer_user_id = ${order.buyerId} AND game_id = ${order.gameId} AND id <> ${orderId}
      AND status IN ('created', 'paid', 'partially_refunded', 'disputed')
  `;
  if (newer && newer.status !== 'created') return { hasGame: false, change: null, pages: [] };
  if (newer) await tx`UPDATE orders SET status = 'expired' WHERE id = ${newer.id}`;
  await tx`UPDATE orders SET status = ${status} WHERE id = ${orderId} AND status <> ${status}`;
  if (lacksGame) {
    await tx`
      UPDATE entitlements SET status = 'active', revoked_at = NULL WHERE order_id = ${orderId}
    `;
  }
  return {
    hasGame: lacksGame || order.licence === 'active',
    change: lacksGame ? 'restored' : null,
    pages: newer?.page ? [newer.page] : [],
  };
}
