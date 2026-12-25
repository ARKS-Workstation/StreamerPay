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
    SELECT o.id, g.title AS game,
      (SELECT jsonb_build_object('file', p.file, 'alt', p.alt) FROM game_media p
        WHERE p.game_id = g.id AND p.kind = 'capsule') AS capsule,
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
