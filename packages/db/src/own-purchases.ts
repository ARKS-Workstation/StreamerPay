import { OWN_PURCHASE, RETENTION_DAYS } from '@sp/config';
import { samePersonName } from '@sp/domain';
import type postgres from 'postgres';

import { accountsOfCreators } from './accounts';
import type { AttributionReason } from './attribution';
import { moveOwnPurchase } from './reversals';

/**
 * Sales that turn out later to be the streamer's own purchase (plan 13, T53; Creator Terms 8.3). What
 * can be told as a sale is paid is told then (`attributeOrder`). Two signs may come after it: the
 * streamer pays for an order of their own with the same card, or the name on the payment is the name on
 * their bank account, once they have given it.
 */

/** Payments and payout details of these last days are looked at: a missed run is made up for. */
const LOOK_BACK_DAYS = 7;

/**
 * Makes a credited sale the streamer's own purchase, and takes back what they and their inviter earned
 * on it: the commission goes to the publisher, the share to the platform, and the boost back where it
 * came from. Its slot stays used. In the caller's transaction. False when somebody was faster, or a
 * founder has looked at the order: people who live together share a card, and it has a name (8.4).
 */
export async function foundOwnPurchase(
  tx: postgres.TransactionSql,
  orderId: string,
  reasons: readonly AttributionReason[],
  now: Date,
): Promise<boolean> {
  await tx`SELECT FROM orders WHERE id = ${orderId} FOR NO KEY UPDATE`;
  const changed = await tx`
    UPDATE orders SET attribution = 'self_purchase', attribution_reasons = ${[...reasons]}::text[]
    WHERE id = ${orderId} AND attribution = 'credited'
      AND NOT EXISTS (SELECT 1 FROM order_corrections WHERE order_id = orders.id)
  `;
  if (changed.count === 0) return false;
  // Of a sale that was refunded there is nothing to move, and one without its posting is posted so.
  await moveOwnPurchase(tx, orderId, now);
  return true;
}

export interface OwnPurchasesFound {
  /** Sales that were the streamer's own purchase. */
  found: number;
  failed: { orderId: string; error: unknown }[];
}

/** Looks for them among what is new in the last days. The worker does so once a day. */
export async function findOwnPurchases(sql: postgres.Sql, now: Date): Promise<OwnPurchasesFound> {
  const since = new Date(now.getTime() - LOOK_BACK_DAYS * 86_400_000);
  const signs = new Map<string, AttributionReason[]>();
  const add = (orderId: string, reason: AttributionReason) =>
    signs.set(orderId, [...(signs.get(orderId) ?? []), reason]);
  for (const { orderId } of await byCard(sql, since)) add(orderId, 'card');
  for (const { orderId, name, payoutNames } of await byName(sql, since, now)) {
    if (payoutNames.some((other) => samePersonName(name, other))) add(orderId, 'payout_name');
  }
  const run: OwnPurchasesFound = { found: 0, failed: [] };
  for (const [orderId, reasons] of signs) {
    try {
      if (await sql.begin((tx) => foundOwnPurchase(tx, orderId, reasons, now))) run.found += 1;
    } catch (error) {
      run.failed.push({ orderId, error });
    }
  }
  return run;
}

/** Sales with a streamer's code, paid with a card that has now paid for an order of their own. */
const byCard = (sql: postgres.Sql, since: Date) => sql<{ orderId: string }[]>`
  SELECT DISTINCT o.id AS "orderId"
  FROM orders own
  JOIN ${accountsOfCreators(sql)} theirs ON theirs.user_id = own.buyer_user_id
  JOIN creator_codes k ON k.creator_id = theirs.creator_id
  JOIN orders o ON o.creator_code_id = k.id AND o.card_fingerprint = own.card_fingerprint
  WHERE own.paid_at >= ${since} AND o.id <> own.id AND o.attribution = 'credited'
    AND o.paid_at >= own.paid_at - make_interval(months => ${OWN_PURCHASE.cardMonths})
  ORDER BY o.id
`;

/**
 * The name on the payment of each sale of a streamer whose payout names we know. It is in Stripe's
 * message about the payment, for as long as we keep and use that (policy 8.1), and nowhere else.
 */
const byName = (sql: postgres.Sql, since: Date, now: Date) => sql<
  { orderId: string; name: string; payoutNames: string[] }[]
>`
  SELECT o.id AS "orderId", paid.payload #>> '{data,object,customer_details,name}' AS name,
    array_agg(DISTINCT payee.payout_name) AS "payoutNames"
  FROM orders o
  JOIN creator_codes k ON k.id = o.creator_code_id
  JOIN payout_profiles payee ON payee.creator_id = k.creator_id
  JOIN stripe_events paid ON paid.type = 'checkout.session.completed'
    AND paid.payload #>> '{data,object,payment_intent}' = o.stripe_payment_intent_id
  WHERE o.attribution = 'credited'
    AND o.paid_at >= ${now}::timestamptz - make_interval(days => ${RETENTION_DAYS.paymentMessages})
    AND (o.paid_at >= ${since} OR payee.created_at >= ${since})
    AND paid.payload #>> '{data,object,customer_details,name}' IS NOT NULL
  GROUP BY o.id, paid.event_id ORDER BY o.id
`;
