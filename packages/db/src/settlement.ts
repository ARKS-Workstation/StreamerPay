import type { PaymentFacts, PaymentRef } from '@sp/domain';
import type postgres from 'postgres';

import { attributeOrder, type Attribution } from './attribution';
import { postDisputeFees } from './disputes';
import { openQueueItem } from './founder-queue';
import { placeHold, releaseHold } from './holds';
import { syncWithFacts, type PaymentDeps, type PaymentOutcome } from './payments';
import { saleMoney, type SaleMoney } from './refunds';
import { alertsAreOff } from './refund-rate';
import { followMoneyBack, type SaleMove } from './reversals';
import { postSale, type SalePosting } from './sale';
import { settleSecondPayments } from './second-payments';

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
  /** What the ledger did because the money went back; null when there was nothing to do. */
  moved: SaleMove | null;
  /**
   * Whether what everybody earns on the order waits from now on, since a part of the money went back
   * or all of it is on its way, or no longer does; null when that is as it was.
   */
  held: boolean | null;
  /** Whether the ledger has all of it. False while Stripe has not said what a card cost. */
  settled: boolean;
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
 * Settles an order, in one transaction: whose sale it is, who gets what of it, and that nobody does
 * once the money is back with the buyer. What there is to do follows from what the order says by now,
 * so a run that died half way, a repeat and two at once all end the same. Of `charge`, which may be
 * older than that, it takes only what never changes: the fee, once there is one.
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
        unsettled: boolean;
        attribution: Attribution | null;
        nCents: string | null;
        chargeId: string | null;
        risk: string | null;
        warned: boolean;
      }[]
    >`
      SELECT status, paid_at AS "paidAt", unsettled_since IS NOT NULL AS unsettled, attribution,
        n_cents AS "nCents", stripe_charge_id AS "chargeId", radar_risk_level AS risk,
        fraud_warned_at IS NOT NULL AS warned
      FROM orders WHERE id = ${orderId} FOR NO KEY UPDATE
    `;
    const settlement: Settlement = {
      ...{ attributed: null, sale: null, moved: null, held: null, settled: true },
    };
    if (!order) return settlement;

    settlement.settled = await settleSecondPayments(tx, { orderId, charge, now });
    let posted = false;
    if (order.paidAt) {
      if (!order.attribution) settlement.attributed = await attributeOrder(tx, orderId, now);
      if (order.nCents === null) {
        // Another payment may name this order too, when a buyer paid twice. Its fee is not ours.
        const transaction = charge?.id === order.chargeId ? charge.transaction : null;
        settlement.sale = await postSale(tx, { orderId, transaction, now });
      }
      // A sale that is not in the ledger yet cannot be taken out of it: both come with the card fee.
      if (settlement.sale === 'waits_for_fee') settlement.settled = false;
      else settlement.moved = await followMoneyBack(tx, orderId, now);
      const money = await saleMoney(tx, orderId);
      settlement.held = await followPart(tx, orderId, money, now);
      if (order.warned) await followWarning(tx, orderId, money.state, now);
      // What a part does to a sale is not worked out yet, and what Stripe took for it waits too (P4).
      posted = settlement.sale !== 'waits_for_fee' && money.state !== 'part';
    }
    await postDisputeFees(tx, { orderId, sale: posted, now });
    if (order.unsettled && settlement.settled) {
      await tx`UPDATE orders SET unsettled_since = NULL WHERE id = ${orderId}`;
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

/** Why an order is held of which a part of the money went to the buyer, by how it went. */
const PART_HELD = { refund: 'partial_refund', dispute: 'partial_dispute' } as const;

/**
 * Holds what everybody earns on an order when only a part of its money goes to the buyer, and brings it
 * to the founders: what that does to each line is worked out later (P4, M5.3). Nothing is posted until
 * then. It ends when the rest goes too, or the part comes back.
 *
 * While all of it is on its way, nobody is paid from it either: that ends when the buyer has it, and
 * the sale is taken back, or when it comes back to us. Says what it changed, as `Settlement.held`.
 */
async function followPart(
  tx: postgres.TransactionSql,
  orderId: string,
  { state, totalCents, out }: SaleMoney,
  now: Date,
): Promise<boolean | null> {
  let changed = false;
  for (const by of ['refund', 'dispute'] as const) {
    const hold = { reason: PART_HELD[by], actor: 'system:settlement', now };
    const parts = state === 'part' ? out.filter((one) => one.by === by) : [];
    for (const { id, cents } of parts) {
      await openQueueItem(tx, {
        kind: 'partial_refund',
        subject: `stripe:${id}`,
        evidence: {
          ...{ order_id: orderId, cause: by },
          ...{ amount_cents: Number(cents), total_cents: Number(totalCents) },
        },
        now,
      });
    }
    const change = parts.length > 0 ? placeHold : releaseHold;
    if (await change(tx, { orderId }, hold)) changed = true;
  }
  const hold = { reason: 'refund_pending', actor: 'system:settlement', now } as const;
  const change = state === 'leaving' ? placeHold : releaseHold;
  if (await change(tx, { orderId }, hold)) changed = true;
  return changed ? state === 'part' || state === 'leaving' : null;
}

/**
 * Of `orders o`: a card network said that its card was probably stolen, and nobody has said since that
 * it was not. That is the bank, when it decides a dispute for us, or a founder, who let the sale go or
 * decided whose it is.
 */
export const probablyStolen = (sql: postgres.Sql | postgres.TransactionSql) => sql`(
  o.fraud_warned_at IS NOT NULL
  AND NOT EXISTS (
    SELECT FROM disputes d
    WHERE d.order_id = o.id AND d.second_payment_id IS NULL AND d.status = 'won'
  )
  AND NOT EXISTS (
    SELECT FROM hold_events h
    WHERE h.order_id = o.id AND h.creator_id IS NULL AND h.reason = 'fraud_review'
      AND h.action = 'release' AND starts_with(h.actor, 'founder:')
      AND h.created_at >= o.fraud_warned_at
  )
  AND NOT EXISTS (SELECT FROM order_corrections c WHERE c.order_id = o.id)
)`;

/** Who holds what a sale earns that was probably paid with a stolen card. */
const SETTLEMENT = 'system:settlement';

/**
 * The money of a sale that was probably paid with a stolen card goes back at once (`refundByItself`).
 * While it does not, since the bank sent the refund back, nobody is paid for the sale either: what it
 * earns is held, and a flag in the queue has the founders take the sale back or let it go (Creator Terms
 * 8.6, 27.2). It ends by itself once the money goes back after all, or the bank decides a dispute about
 * it for us.
 */
async function followWarning(
  tx: postgres.TransactionSql,
  orderId: string,
  state: SaleMoney['state'],
  now: Date,
): Promise<void> {
  const [sale] = await tx<{ stolen: boolean; heldBy: string | null }[]>`
    SELECT ${probablyStolen(tx)} AS stolen, (
      SELECT CASE action WHEN 'place' THEN actor END FROM hold_events h
      WHERE h.order_id = o.id AND h.creator_id IS NULL AND h.reason = 'fraud_review'
      ORDER BY h.created_at DESC, h.id DESC LIMIT 1
    ) AS "heldBy"
    FROM orders o WHERE o.id = ${orderId} AND o.attribution = 'credited'
  `;
  if (!sale) return;
  const hold = { reason: 'fraud_review', actor: SETTLEMENT, now } as const;
  if (sale.stolen && state === 'here' && sale.heldBy === null) {
    // The flag before the hold, as whoever decides about it takes them.
    await openQueueItem(tx, {
      ...{ kind: 'fraud_flag', subject: `order:${orderId}`, now },
      evidence: {
        summary: 'Paid with a card that was probably stolen, and we still have the money',
        facts: [
          { label: 'Order', value: { code: orderId } },
          {
            label: 'What it earns',
            value: {
              text: 'Is on hold. Take the sale back on the page of the streamer’s sales, or release it if the card was the buyer’s own.',
            },
          },
        ],
      },
    });
    await placeHold(tx, { orderId }, hold);
  }
  if (sale.heldBy === SETTLEMENT && (state === 'back' || !sale.stolen)) {
    await releaseHold(tx, { orderId }, hold);
  }
}

/**
 * Tells the streamer's overlay and badge that somebody bought a game with their code, and nothing
 * else (plan 9.6, 9.7). While too many of the code's recent orders were refunded (T54) the sale is
 * silent: the counter has it, and nothing ever shows it. The caller does it once for an order, as the
 * last thing in its transaction: the streamer's next event waits for it.
 */
export async function announceSale(
  tx: postgres.TransactionSql,
  orderId: string,
  now: Date,
): Promise<void> {
  await tx`
    INSERT INTO sale_events (creator_id, game_id, kind, silent, created_at)
    SELECT c.id, o.game_id, 'sale', ${alertsAreOff(tx, tx`k.id`, now)}, ${now}
    FROM orders o
    JOIN creator_codes k ON k.id = o.creator_code_id
    JOIN creators c ON c.id = k.creator_id
    -- Of an account that is closed nothing is kept but its money.
    WHERE o.id = ${orderId} AND c.status <> 'closed'
  `;
}
