import { cardFeeCents, type PaymentFacts } from '@sp/domain';
import type postgres from 'postgres';

import { insertEntryGroup } from './ledger';

/**
 * Money for a game that its buyer had already paid for (plan 6.4, Refund Policy 13.1). Nobody earns
 * on it, and it goes back. What Stripe keeps of it for the card is a cost of the company.
 */

export interface SecondPayment {
  paymentIntentId: string;
  /** The order whose page it was paid on. */
  orderId: string;
  chargeId: string;
  totalCents: bigint;
  taxCents: bigint;
  paidAt: Date;
}

/** Puts one down, in the caller's transaction, which holds its order. False when it was there. */
export async function recordSecondPayment(
  tx: postgres.TransactionSql,
  payment: SecondPayment,
): Promise<boolean> {
  const added = await tx`
    INSERT INTO second_payments (payment_intent_id, order_id, charge_id, total_cents, tax_cents, paid_at)
    VALUES (${payment.paymentIntentId}, ${payment.orderId}, ${payment.chargeId},
            ${payment.totalCents.toString()}, ${payment.taxCents.toString()}, ${payment.paidAt})
    ON CONFLICT (payment_intent_id) DO NOTHING
  `;
  return added.count > 0;
}

/**
 * Posts what the card cost of an order's second payments, once Stripe has said it: `charge` is one of
 * them, or that of the order itself, of which this takes nothing. In the caller's transaction, which
 * holds the order. False while there is one whose fee nobody knows.
 */
export async function settleSecondPayments(
  tx: postgres.TransactionSql,
  { orderId, charge, now }: { orderId: string; charge: PaymentFacts['charge']; now: Date },
): Promise<boolean> {
  const fee = charge?.transaction ? cardFeeCents(charge.transaction) : null;
  if (charge && fee !== null) {
    const [settled] = await tx<{ id: string }[]>`
      UPDATE second_payments SET fee_cents = ${fee.toString()}
      WHERE order_id = ${orderId} AND charge_id = ${charge.id} AND fee_cents IS NULL
      RETURNING payment_intent_id AS id
    `;
    if (settled) {
      await insertEntryGroup(tx, {
        key: `second_payment:${settled.id}`,
        kind: 'cost',
        orderId,
        lines: [
          {
            accountType: 'company_cost',
            line: 'unreturned_fee',
            amountCents: -fee,
            availableAt: now,
          },
        ],
      });
    }
  }
  const [open] = await tx`
    SELECT 1 FROM second_payments WHERE order_id = ${orderId} AND fee_cents IS NULL LIMIT 1
  `;
  return !open;
}
