import { readOrderSnapshot, stageOf, type DisputedPayment, type DisputeRecords } from '@sp/domain';
import type postgres from 'postgres';

import { minutesIn, playedMinutes } from './play';

/**
 * What our own records say of a payment that a buyer disputes (plan 6.7; Refund Policy 14.4): the
 * receipt, the downloads, the activations and the playtime. The licence that came with the order has
 * them all, and they stay while the dispute is open (`order_is_open`), however old they are.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

export interface DisputedOrder {
  payment: DisputedPayment;
  records: DisputeRecords;
}

/** Null when nobody waits for an answer. */
export async function disputedOrder(sql: Sql, disputeId: string): Promise<DisputedOrder | null> {
  const [found] = await sql<
    {
      status: string;
      secondPaymentId: string | null;
      orderId: string;
      game: string;
      paidAt: Date;
      taxCents: string;
      totalCents: string;
      snapshot: unknown;
      ipCountry: string | null;
      taxCountry: string | null;
      receiptAt: Date | null;
      copyId: string | null;
    }[]
  >`
    SELECT d.status, d.second_payment_id AS "secondPaymentId", o.id AS "orderId", g.title AS game,
      coalesce(p.paid_at, o.paid_at) AS "paidAt",
      coalesce(p.tax_cents, o.tax_cents) AS "taxCents",
      coalesce(p.total_cents, o.total_cents) AS "totalCents",
      o.snapshot, o.ip_country AS "ipCountry", o.tax_country AS "taxCountry",
      (SELECT m.sent_at FROM messages m
       WHERE m.idempotency_key = 'receipt:' || o.id::text) AS "receiptAt",
      (SELECT e.id FROM entitlements e WHERE e.order_id = o.id) AS "copyId"
    FROM disputes d
    JOIN orders o ON o.id = d.order_id
    JOIN games g ON g.id = o.game_id
    LEFT JOIN second_payments p ON p.payment_intent_id = d.second_payment_id
    WHERE d.id = ${disputeId}
  `;
  if (!found) throw new Error('no such dispute');
  const stage = stageOf(found.status);
  if (!stage) return null;
  const { orderId, secondPaymentId, copyId, snapshot, taxCents, totalCents } = found;
  const { game, paidAt, receiptAt, ipCountry, taxCountry } = found;
  // Those that were decided. One that never went to Stripe was called off since the bank had the money
  // already (`followRefunds`), and one that failed never reached the buyer: we owe them both.
  const refunds = await sql<
    { at: Date; cents: string; stripeRefundId: string | null; done: boolean }[]
  >`
    SELECT updated_at AS at, amount_cents AS cents, stripe_refund_id AS "stripeRefundId",
      status = 'succeeded' AS done
    FROM refunds
    WHERE order_id = ${orderId} AND second_payment_id IS NOT DISTINCT FROM ${secondPaymentId}
      AND (status IN ('pending', 'succeeded', 'failed')
           OR (status = 'canceled' AND stripe_refund_id IS NULL))
    ORDER BY updated_at, id
  `;
  const arrived = refunds.filter(({ done }) => done);
  const total = BigInt(totalCents);
  const back = arrived.reduce((sum, { cents }) => sum + BigInt(cents), 0n);
  const used = copyId ? await useOf(sql, copyId) : NOTHING;
  const { listPriceCents, discountCents, legal, ...terms } = readOrderSnapshot(snapshot);
  return {
    payment: {
      stage,
      refunded: back >= total,
      owed: secondPaymentId !== null || refunds.length > arrived.length,
      used: used.activations.length > 0 || used.playedMinutes > 0,
    },
    records: {
      ...{ orderId, game, paidAt, listPriceCents, discountCents, ipCountry, taxCountry, ...used },
      ...{ taxCents: BigInt(taxCents), totalCents: total, second: secondPaymentId !== null },
      receiptAt,
      agreed: {
        ...{ buyerTerms: legal.buyerTerms, refundPolicy: legal.refundPolicy },
        refundWindowDays: terms.refundWindowDays,
        refundMaxPlayMinutes: terms.refundMaxPlayMinutes,
      },
      consentedAt: terms.withdrawal?.consentedAt ?? null,
      refunds: arrived.map(({ at, cents, stripeRefundId }) => {
        return { at, cents: BigInt(cents), stripeRefundId };
      }),
    },
  };
}

type Use = Pick<DisputeRecords, 'downloads' | 'activations' | 'sessions' | 'playedMinutes'>;
const NOTHING: Use = { downloads: [], activations: [], sessions: [], playedMinutes: 0 };

/** What was done with a copy of a game. A device that was removed since had it all the same. */
async function useOf(sql: Sql, copyId: string): Promise<Use> {
  return {
    downloads: await sql<DisputeRecords['downloads']>`
      SELECT d.created_at AS at, r.version, r.platform
      FROM downloads d JOIN releases r ON r.id = d.release_id
      WHERE d.entitlement_id = ${copyId} ORDER BY d.created_at, d.id
    `,
    activations: await sql<DisputeRecords['activations']>`
      SELECT first_seen AS at, platform FROM devices
      WHERE entitlement_id = ${copyId} ORDER BY first_seen, id
    `,
    sessions: await sql<DisputeRecords['sessions']>`
      SELECT started_at AS at, ${minutesIn(sql, sql`covered`)} AS minutes, version, platform
      FROM play_sessions WHERE entitlement_id = ${copyId} AND covered <> '{}'
      ORDER BY started_at, session_id
    `,
    playedMinutes: await playedMinutes(sql, copyId),
  };
}
