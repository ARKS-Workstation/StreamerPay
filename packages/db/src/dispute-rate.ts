import { DISPUTE_HOLD } from '@sp/config';
import type postgres from 'postgres';

import { ofItsOwner } from './codes';

/** How many of a streamer's sales a bank has disputed (plan 13, P28, T55; Creator Terms 27.2). */

type Sql = postgres.Sql | postgres.TransactionSql;
type Fragment = postgres.PendingQuery<postgres.Row[]>;

const DAY_MS = 86_400_000;

/** A streamer's sales of the last days, and how many of them a bank has disputed, whoever won. */
export interface DisputeRate {
  sales: number;
  disputed: number;
}

/**
 * Of `orders o` with its code `k`: a sale of the last days. One that a founder has taken back, since it
 * was fraud, still counts: taking it back does not end the hold.
 */
export const recentSale = (sql: Sql, now: Date): Fragment => sql`
  o.attribution IN ('credited', 'fraud') AND ${ofItsOwner(sql)} AND o.paid_at <= ${now}
  AND o.paid_at > ${new Date(now.getTime() - DISPUTE_HOLD.days * DAY_MS)}
`;

/** Of `orders o`: a bank has disputed it, since `after` if given. One that only asks has not. */
export const isDisputed = (sql: Sql, after: Date | null = null): Fragment => sql`EXISTS (
  SELECT 1 FROM disputes d
  WHERE d.order_id = o.id AND d.second_payment_id IS NULL AND d.status NOT LIKE 'warning%'
    AND (${after}::timestamptz IS NULL OR d.created_at > ${after})
)`;

export async function disputeRate(
  sql: Sql,
  { creatorId, now, after = null }: { creatorId: string; now: Date; after?: Date | null },
): Promise<DisputeRate> {
  const [rate] = await sql<DisputeRate[]>`
    SELECT count(*)::int AS sales, count(*) FILTER (WHERE ${isDisputed(sql, after)})::int AS disputed
    FROM orders o JOIN creator_codes k ON k.id = o.creator_code_id
    WHERE k.creator_id = ${creatorId} AND ${recentSale(sql, now)}
  `;
  return rate ?? { sales: 0, disputed: 0 };
}

/** More than we allow, so their payouts wait. */
export const tooManyDisputes = ({ sales, disputed }: DisputeRate): boolean =>
  disputed >= DISPUTE_HOLD.atLeast && disputed * 100 > DISPUTE_HOLD.percent * sales;
