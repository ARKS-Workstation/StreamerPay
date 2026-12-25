import type postgres from 'postgres';

import { queueMessage, type TransactionalQueue } from './messages';

/**
 * The receipt of an order (plan 6.5). Buyer Terms 7.4 promise one for every order, and it confirms what
 * a buyer in the EU or the UK agreed to: without it, the download does not end their right to withdraw
 * (Withdrawal Wording 5.8). So one that could not be sent is sent again, and any that left counts.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** Its template. An order's first receipt has the key `receipt:<order_id>`, the next one `…:2`. */
export const RECEIPT_TEMPLATE = 'receipt';

/** When the first receipt of the order `o` left, as SQL; null while none has. */
export const receiptSentAt = (sql: Sql) => sql`
  (SELECT min(m.sent_at) FROM messages m
   WHERE m.order_id = o.id AND m.template_id = ${RECEIPT_TEMPLATE})
`;

/** An order none of whose receipts could be sent. */
export interface LostReceipt {
  orderId: string;
  /** How many were given up. */
  tried: number;
}

/** After this nobody waits for a receipt, and the founders have been told every day. */
const AGAIN_FOR_DAYS = 30;
/** Each was tried for two hours already. An hour later comes the next, then twice as long, a day at most. */
const pauseHours = (tried: number) => Math.min(24, 2 ** (tried - 1));

/**
 * The orders whose buyers have the game and no receipt, and are due for another one: every one so far
 * was refused or given up. An address that takes no mail from us is not tried again.
 */
export async function lostReceipts(
  sql: postgres.Sql,
  now: Date,
  limit: number,
): Promise<LostReceipt[]> {
  const since = new Date(now.getTime() - AGAIN_FOR_DAYS * 24 * 3_600_000);
  const rows = await sql<(LostReceipt & { givenUpAt: Date })[]>`
    SELECT o.id AS "orderId", receipts.tried, receipts."givenUpAt"
    FROM orders o JOIN users u ON u.id = o.buyer_user_id
    JOIN entitlements e ON e.order_id = o.id
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS tried, max(m.cancelled_at) AS "givenUpAt",
        bool_and(coalesce(m.cancel_reason, '') IN ('refused', 'refused_maybe_sent', 'send_failed'))
          AS lost
      FROM messages m WHERE m.order_id = o.id AND m.template_id = 'receipt'
    ) receipts
    WHERE o.id IN (
        SELECT order_id FROM messages WHERE template_id = 'receipt'
          AND cancel_reason IN ('refused', 'refused_maybe_sent', 'send_failed')
      )
      AND receipts.lost AND o.paid_at >= ${since} AND e.status <> 'revoked' AND u.email IS NOT NULL
    ORDER BY receipts."givenUpAt", o.id
  `;
  return rows
    .filter(({ tried, givenUpAt }) => +now - +givenUpAt >= pauseHours(tried) * 3_600_000)
    .slice(0, limit)
    .map(({ orderId, tried }) => ({ orderId, tried }));
}

/** Queues the next receipt of such an order, once however often it is asked for. */
export async function sendReceiptAgain(
  { sql, queue, now }: { sql: postgres.Sql; queue: TransactionalQueue; now: Date },
  { orderId, tried }: LostReceipt,
  requestId: string,
): Promise<boolean> {
  return sql.begin(async (tx) => {
    // They may have another address by now, or none at all.
    const [buyer] = await tx<{ email: string | null }[]>`
      SELECT u.email FROM orders o JOIN users u ON u.id = o.buyer_user_id WHERE o.id = ${orderId}
    `;
    if (!buyer?.email) return false;
    const { queued } = await queueMessage(tx, queue, {
      ...{ kind: 'receipt', recipient: buyer.email, templateId: RECEIPT_TEMPLATE },
      ...{ idempotencyKey: `receipt:${orderId}:${tried + 1}`, orderId, requestId, now },
    });
    return queued;
  });
}
