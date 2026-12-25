import { readOrderSnapshot } from '@sp/domain';
import type postgres from 'postgres';

import type { GamePicture } from './games';

/** A paid order as an email about it shows it, read from its row as the email goes. */
export interface OrderMail {
  id: string;
  /** The game's name, and its store picture once it has one. */
  game: string;
  capsule: GamePicture | null;
  paidAt: Date;
  listPriceCents: bigint;
  /** The streamer's code and what it took off; null without one. */
  code: { code: string; discountCents: bigint } | null;
  /** What the game cost before any tax that was added. */
  priceCents: bigint;
  taxCents: bigint;
  totalCents: bigint;
  /** The country the tax was worked out for, as an ISO code. */
  taxCountry: string | null;
  /** When the buyer asked for the download at once, which can end their right to withdraw. */
  withdrawalConsentAt: Date | null;
}

/** A refund as the email about it shows it, read from its row as the email goes. */
export interface RefundMail {
  /** The order's. */
  id: string;
  /** The game's name, and its store picture once it has one. */
  game: string;
  capsule: GamePicture | null;
  /** What was paid, what of it went back, and the sales tax in that. */
  paidCents: bigint;
  refundedCents: bigint;
  taxCents: bigint;
  /** Why the money went back; `other` is what somebody did in Stripe's own dashboard. */
  cause: 'asked' | 'paid_twice' | 'fraud_warning' | 'other';
  /** When it was asked for, or else when it was made. */
  at: Date;
  /** Whether the buyer has the game all the same: only a part went back, for instance. */
  keepsGame: boolean;
}

/**
 * The refund that a message is about: the message's key is `refund:` with our ID of it. Null when
 * there is none, or its money never left.
 */
export async function refundMail(
  sql: postgres.Sql | postgres.TransactionSql,
  messageId: string,
): Promise<RefundMail | null> {
  const [row] = await sql<
    (Omit<RefundMail, 'paidCents' | 'refundedCents' | 'taxCents'> & {
      paidCents: string;
      refundedCents: string;
      taxCents: string;
    })[]
  >`
    SELECT o.id, g.title AS game, ${capsuleOf(sql)} AS capsule,
      coalesce(p.total_cents, o.total_cents) AS "paidCents", r.amount_cents AS "refundedCents",
      coalesce(r.tax_cents, 0) AS "taxCents",
      -- One of ours may have been the buyer's own request until we knew better.
      CASE r.path WHEN 'automatic' THEN r.updated_at ELSE r.created_at END AS at,
      CASE
        WHEN r.path = 'automatic' AND r.reason = 'fraud_warning' THEN 'fraud_warning'
        WHEN r.second_payment_id IS NOT NULL THEN 'paid_twice'
        WHEN r.path IN ('self_serve', 'review', 'auto_approved') THEN 'asked'
        ELSE 'other'
      END AS cause,
      EXISTS (
        SELECT 1 FROM entitlements e
        WHERE e.user_id = o.buyer_user_id AND e.game_id = o.game_id AND e.status <> 'revoked'
      ) AS "keepsGame"
    FROM messages m
    JOIN orders o ON o.id = m.order_id
    JOIN games g ON g.id = o.game_id
    JOIN refunds r ON r.order_id = o.id AND m.idempotency_key = 'refund:' || r.id::text
    LEFT JOIN second_payments p ON p.payment_intent_id = r.second_payment_id
    WHERE m.id = ${messageId} AND r.status = 'succeeded'
  `;
  if (!row) return null;
  return {
    ...row,
    paidCents: BigInt(row.paidCents),
    refundedCents: BigInt(row.refundedCents),
    taxCents: BigInt(row.taxCents),
  };
}

/** Of `games g`: its store picture. */
const capsuleOf = (sql: postgres.Sql | postgres.TransactionSql) => sql`(
  SELECT jsonb_build_object('file', p.file, 'alt', p.alt) FROM game_media p
  WHERE p.game_id = g.id AND p.kind = 'capsule'
)`;

/** The order that a message is about; null when it is about none, or about one that is not paid. */
export async function orderMail(
  sql: postgres.Sql | postgres.TransactionSql,
  messageId: string,
): Promise<OrderMail | null> {
  const [row] = await sql<
    {
      id: string;
      game: string;
      capsule: GamePicture | null;
      paidAt: Date;
      taxCents: string;
      totalCents: string;
      taxCountry: string | null;
      withdrawalConsentAt: Date | null;
      snapshot: unknown;
    }[]
  >`
    SELECT o.id, g.title AS game, ${capsuleOf(sql)} AS capsule,
      o.paid_at AS "paidAt", o.tax_cents::text AS "taxCents", o.total_cents::text AS "totalCents",
      o.tax_country AS "taxCountry", o.withdrawal_consent_at AS "withdrawalConsentAt", o.snapshot
    FROM messages m
    JOIN orders o ON o.id = m.order_id
    JOIN games g ON g.id = o.game_id
    WHERE m.id = ${messageId} AND o.paid_at IS NOT NULL
  `;
  if (!row) return null;
  const { snapshot, taxCents, totalCents, ...order } = row;
  const placed = readOrderSnapshot(snapshot);
  return {
    ...order,
    taxCents: BigInt(taxCents),
    totalCents: BigInt(totalCents),
    listPriceCents: placed.listPriceCents,
    priceCents: placed.priceCents,
    code: placed.code && { code: placed.code.code, discountCents: placed.discountCents },
  };
}
