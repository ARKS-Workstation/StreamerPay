import type { PaymentFacts, PaymentRef } from '@sp/domain';
import type postgres from 'postgres';

import { attributeOrder, type Attribution } from './attribution';
import { placeHold } from './holds';
import { syncWithFacts, type PaymentDeps, type PaymentOutcome } from './payments';
import { postSale, type SalePosting } from './sale';

/**
 * What a payment means for everybody but its buyer (plan 5, 6.2): whose sale it is, and who gets
 * what of it. It follows the buyer's side (`syncPayment`), in a transaction of its own: whatever may
 * be wrong here, a buyer who paid has their game.
 */

export interface Settlement {
  /** Whose sale it is, if that was decided just now. */
  attributed: Attribution | null;
  /** What became of the sale just now; null when that was settled before, or nobody has paid. */
  sale: SalePosting | null;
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
  const { outcome, facts } = await syncWithFacts(deps, ref, requestId);
  if (outcome.result !== 'synced') return outcome;
  return { ...outcome, ...(await settleOrder(deps, outcome.orderId, facts?.charge ?? null)) };
}

/**
 * What Radar calls a payment that was more likely than others made with a stolen card. It blocks the
 * highest risk by itself, unless somebody let such a payment through.
 */
export const RISKY = ['elevated', 'highest'];

/**
 * Settles a paid order, in one transaction. What there is to do follows from what the order says by
 * now, so a run that died half way, a repeat and two at once all end the same. Of `charge`, which may
 * be older than that, it takes only what never changes: the fee, once there is one.
 */
export function settleOrder(
  { sql, clock = () => new Date() }: Pick<PaymentDeps, 'sql' | 'clock'>,
  orderId: string,
  charge: PaymentFacts['charge'],
): Promise<Settlement> {
  return sql.begin(async (tx) => {
    const now = clock();
    // One at a time: whoever comes second waits here, and then finds it done.
    const [order] = await tx<
      {
        status: string;
        paidAt: Date | null;
        attribution: Attribution | null;
        nCents: string | null;
        chargeId: string | null;
        risk: string | null;
        warned: boolean;
      }[]
    >`
      SELECT status, paid_at AS "paidAt", attribution, n_cents AS "nCents",
        stripe_charge_id AS "chargeId", radar_risk_level AS risk, fraud_warned_at IS NOT NULL AS warned
      FROM orders WHERE id = ${orderId} FOR NO KEY UPDATE
    `;
    const settlement: Settlement = { attributed: null, sale: null };
    if (!order?.paidAt) return settlement;

    if (!order.attribution) settlement.attributed = await attributeOrder(tx, orderId);
    if (order.nCents === null) {
      // Another payment may name this order too, when a buyer paid twice. Its fee is not ours.
      const transaction = charge?.id === order.chargeId ? charge.transaction : null;
      settlement.sale = await postSale(tx, { orderId, transaction, now });
    }
    if (settlement.attributed === 'credited') {
      if (order.risk !== null && RISKY.includes(order.risk)) {
        // What the sale earns, its alert and its boost wait until it would clear (plan 13, P28).
        const hold = { reason: 'radar_elevated', actor: 'system:settlement', now } as const;
        await placeHold(tx, { orderId }, hold);
      } else if (order.status === 'paid' && !order.warned) {
        // A sale that was given back before we heard of it is no news any more.
        await announceSale(tx, orderId, now);
      }
    }
    return settlement;
  });
}

/**
 * Tells the streamer's overlay and badge that somebody bought a game with their code, and nothing
 * else (plan 9.6, 9.7). The caller does it once for an order, as the last thing in its transaction:
 * the streamer's next event waits for it.
 */
export async function announceSale(
  tx: postgres.TransactionSql,
  orderId: string,
  now: Date,
): Promise<void> {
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
