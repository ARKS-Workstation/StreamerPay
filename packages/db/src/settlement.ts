import type { PaymentRef } from '@sp/domain';
import type postgres from 'postgres';

import { attributeOrder, type Attribution } from './attribution';
import { syncPayment, type PaymentDeps, type PaymentOutcome } from './payments';

/**
 * What a payment means for everybody but its buyer (plan 5, 6.2): whose sale it is. It follows the
 * buyer's side (`syncPayment`), in a transaction of its own: whatever may be wrong here, a buyer who
 * paid has their game.
 */

export interface Settlement {
  /** Whose sale it is, if that was decided just now. */
  attributed: Attribution | null;
}

export type FollowedPayment =
  | Exclude<PaymentOutcome, { result: 'synced' }>
  | (Extract<PaymentOutcome, { result: 'synced' }> & Settlement);

/**
 * All that comes of a payment: its order first, and then what the order means for the others. Safe
 * to run at any time, any number of times and at once.
 */
export async function followPayment(
  deps: PaymentDeps,
  ref: PaymentRef,
  requestId: string,
): Promise<FollowedPayment> {
  const outcome = await syncPayment(deps, ref, requestId);
  if (outcome.result !== 'synced') return outcome;
  return { ...outcome, ...(await settleOrder(deps, outcome.orderId)) };
}

/**
 * Settles a paid order, in one transaction. Everything it does follows from what the order says by
 * now, so a run that died half way, a repeat and two at once all end the same.
 */
export function settleOrder(
  { sql, clock = () => new Date() }: Pick<PaymentDeps, 'sql' | 'clock'>,
  orderId: string,
): Promise<Settlement> {
  return sql.begin(async (tx) => {
    // One at a time: whoever comes second waits here, and then finds it done.
    const [order] = await tx<
      { status: string; paidAt: Date | null; attribution: Attribution | null }[]
    >`
      SELECT status, paid_at AS "paidAt", attribution FROM orders WHERE id = ${orderId}
      FOR NO KEY UPDATE
    `;
    if (!order?.paidAt || order.attribution) return { attributed: null };
    const attributed = await attributeOrder(tx, orderId);
    // A sale that was given back before we heard of it is no news any more.
    if (attributed === 'credited' && order.status === 'paid') await announce(tx, orderId, clock());
    return { attributed };
  });
}

/**
 * Tells the streamer's overlay and badge that somebody bought a game with their code, and nothing
 * else (plan 9.6, 9.7). The caller does it once for an order, as the last thing in its transaction:
 * the streamer's next event waits for it.
 */
async function announce(tx: postgres.TransactionSql, orderId: string, now: Date): Promise<void> {
  await tx`
    INSERT INTO sale_events (creator_id, game_id, kind, created_at)
    SELECT c.id, o.game_id, 'sale', ${now}
    FROM orders o
    JOIN creator_codes k ON k.id = o.creator_code_id
    JOIN creators c ON c.id = k.creator_id
    -- Of an account that is closed nothing is kept but its money.
    WHERE o.id = ${orderId} AND c.status <> 'closed'
  `;
}
