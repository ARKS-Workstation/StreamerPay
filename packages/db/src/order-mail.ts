import { readOrderSnapshot } from '@sp/domain';
import type postgres from 'postgres';

import type { GamePicture } from './games';
import { refundCause, type RefundCause } from './refunds';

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
  cause: RefundCause;
  /** Whether the buyer has the money, or the bank sent it back to us. */
  status: 'arrived' | 'sent_back';
  /** Some other way than to the card is how a founder paid back what its bank could not accept. */
  to: 'card' | 'another_way';
  /** When it was asked for, or else when it was made. */
  at: Date;
  /** Whether the buyer has the game all the same: only a part went back, for instance. */
  keepsGame: boolean;
}

/**
 * The refund that a message is about: the message's key is `refund:` with our ID of it, or
 * `refund_failed:`. Null when there is none, or it is still on its way.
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
      -- What a founder paid some other way is for the refund that had come back.
      coalesce(CASE WHEN r.reason = 'paid_another_way' THEN (
        SELECT ${refundCause(sql)} FROM refunds r
        WHERE r.order_id = o.id AND r.second_payment_id IS NOT DISTINCT FROM p.payment_intent_id
          AND r.status = 'failed'
        ORDER BY r.updated_at DESC, r.id DESC LIMIT 1
      ) END, ${refundCause(sql)}) AS cause,
      CASE r.status WHEN 'succeeded' THEN 'arrived' ELSE 'sent_back' END AS status,
      CASE WHEN r.stripe_refund_id IS NULL THEN 'another_way' ELSE 'card' END AS "to",
      EXISTS (
        SELECT 1 FROM entitlements e
        WHERE e.user_id = o.buyer_user_id AND e.game_id = o.game_id AND e.status <> 'revoked'
      ) AS "keepsGame"
    FROM messages m
    JOIN orders o ON o.id = m.order_id
    JOIN games g ON g.id = o.game_id
    JOIN refunds r ON r.order_id = o.id
      AND m.idempotency_key IN ('refund:' || r.id::text, 'refund_failed:' || r.id::text)
    LEFT JOIN second_payments p ON p.payment_intent_id = r.second_payment_id
    WHERE m.id = ${messageId} AND r.status IN ('succeeded', 'failed')
  `;
  if (!row) return null;
  return {
    ...row,
    paidCents: BigInt(row.paidCents),
    refundedCents: BigInt(row.refundedCents),
    taxCents: BigInt(row.taxCents),
  };
}

/** A request for a refund that a person declined, read from its row as the email goes. */
export interface DeclinedMail {
  /** The order's. */
  id: string;
  /** The game's name, and its store picture once it has one. */
  game: string;
  capsule: GamePicture | null;
  askedAt: Date;
  /** Why, in the words of the founder who decided. */
  why: string;
}

/** The request that a message is about: the message's key is `refund_declined:` with our ID of it. */
export async function declinedMail(
  sql: postgres.Sql | postgres.TransactionSql,
  messageId: string,
): Promise<DeclinedMail | null> {
  const [row] = await sql<DeclinedMail[]>`
    SELECT o.id, g.title AS game, ${capsuleOf(sql)} AS capsule, r.created_at AS "askedAt",
           r.reason AS why
    FROM messages m
    JOIN orders o ON o.id = m.order_id
    JOIN games g ON g.id = o.game_id
    JOIN refunds r ON r.order_id = o.id AND m.idempotency_key = 'refund_declined:' || r.id::text
    WHERE m.id = ${messageId} AND r.status = 'declined' AND r.reason IS NOT NULL
  `;
  return row ?? null;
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
