import { REFUND_RATE } from '@sp/config';
import type postgres from 'postgres';

import { ofItsOwner } from './codes';

/**
 * The share of a code's recent orders that was refunded (plan 13, P28, T54; Creator Terms 21.3): while
 * it is too high, no sale with the code shows on the streamer's overlay or in the game. What the sales
 * earn is not affected.
 */

type Sql = postgres.Sql | postgres.TransactionSql;
type Fragment = postgres.PendingQuery<postgres.Row[]>;

const DAY_MS = 86_400_000;

/**
 * The orders with a code at a moment, since it is its owner's. A payment too many went back by itself
 * (Refund Policy 13.1), which says nothing about what the streamer sold.
 */
const ordersWith = (sql: Sql, code: Fragment, now: Date): Fragment => sql`
  SELECT o.paid_at, o.status FROM orders o JOIN creator_codes own ON own.id = o.creator_code_id
  WHERE o.creator_code_id = ${code} AND ${ofItsOwner(sql, 'own')} AND o.paid_at <= ${now} AND NOT EXISTS (
    SELECT FROM refunds r WHERE r.order_id = o.id AND r.second_payment_id IS NULL
      AND r.path = 'automatic' AND r.reason = 'paid_twice'
  )
`;

/** The recent ones of them, and how many of those were refunded in full. */
const recentOrders = (sql: Sql, code: Fragment, now: Date): Fragment => sql`
  SELECT count(*)::int AS orders, count(*) FILTER (WHERE status = 'refunded')::int AS refunded
  FROM (${ordersWith(sql, code, now)}) with_code
  WHERE paid_at >= least(${new Date(now.getTime() - REFUND_RATE.days * DAY_MS)}, (
    SELECT paid_at FROM (${ordersWith(sql, code, now)}) past
    ORDER BY paid_at DESC OFFSET ${REFUND_RATE.orders - 1} LIMIT 1
  ))
`;

const tooMany = (sql: Sql): Fragment => sql`
  recent.orders >= ${REFUND_RATE.orders}
  AND recent.refunded * 100 > ${REFUND_RATE.percent} * recent.orders
`;

/** Whether alerts are off for a code, given as SQL, to read as a condition. */
export const alertsAreOff = (sql: Sql, code: Fragment, now: Date): Fragment => sql`EXISTS (
  SELECT FROM (${recentOrders(sql, code, now)}) recent WHERE ${tooMany(sql)}
)`;

/** A code and its recent orders, whose number says how far the count goes back. */
export interface CodeRefunds {
  code: string;
  orders: number;
  refunded: number;
  /** More than the share that we allow, so its sales show nowhere. */
  alertsOff: boolean;
}

/** Each code of a streamer's, the one that they share first. */
export const codeRefunds = (sql: Sql, creatorId: string, now: Date): Promise<CodeRefunds[]> =>
  sql<CodeRefunds[]>`
    SELECT k.code, recent.orders, recent.refunded, ${tooMany(sql)} AS "alertsOff"
    FROM creator_codes k
    CROSS JOIN LATERAL (${recentOrders(sql, sql`k.id`, now)}) recent
    WHERE k.creator_id = ${creatorId} ORDER BY k.is_primary DESC, k.created_at DESC, k.id
  `.then((rows) => [...rows]);
