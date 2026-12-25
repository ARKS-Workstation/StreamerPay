import type postgres from 'postgres';

import type { OrderStatus } from './order-state';

/**
 * What the console's command palette looks up that has no search of its own (design 7.2): an order
 * by its ID, and a payout batch by its month.
 */

export type BatchStatus = 'draft' | 'approved' | 'exported' | 'closed';

export interface OrderHit {
  id: string;
  buyerId: string;
  game: string;
  status: OrderStatus;
  /** When it was paid; or else when its checkout began. */
  at: Date;
}

/** The order with this ID, or those whose ID begins with it, the newest first: at least 8 digits. */
export async function findOrders(
  sql: postgres.Sql,
  typed: string,
  limit: number,
): Promise<OrderHit[]> {
  const digits = typed.trim().replace(/-/g, '');
  if (!/^[0-9a-f]{8,32}$/i.test(digits)) return [];
  return sql<OrderHit[]>`
    SELECT o.id, o.buyer_user_id AS "buyerId", g.title AS game, o.status,
           coalesce(o.paid_at, o.created_at) AS at
    FROM orders o JOIN games g ON g.id = o.game_id
    WHERE o.id BETWEEN ${digits.padEnd(32, '0')}::uuid AND ${digits.padEnd(32, 'f')}::uuid
    ORDER BY o.id DESC LIMIT ${limit}
  `;
}

export interface BatchHit {
  id: string;
  /** The month that it pays, as "2027-02". */
  month: string;
  status: BatchStatus;
}

/** The payout batches of a month, as "2027-02", "February 2027" or a part of it; the latest first. */
export async function findBatches(
  sql: postgres.Sql,
  typed: string,
  limit: number,
): Promise<BatchHit[]> {
  const words = typed.trim().replace(/[\\%_]/g, '\\$&');
  if (words === '') return [];
  return sql<BatchHit[]>`
    SELECT id, to_char(period, 'YYYY-MM') AS month, status FROM payout_batches
    WHERE to_char(period, 'YYYY-MM') LIKE ${`${words}%`}
      OR to_char(period, 'FMMonth YYYY') ILIKE ${`%${words}%`}
    ORDER BY period DESC LIMIT ${limit}
  `;
}
