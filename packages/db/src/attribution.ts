import { OWN_PURCHASE, TYPED_FAR } from '@sp/config';
import type postgres from 'postgres';

import { accountsOfCreators } from './accounts';
import { ofItsOwner } from './codes';
import type { ATTRIBUTION_REASONS, ATTRIBUTIONS } from './schema/commerce';

/** Whose sale a paid order is (plan 6.2). */
export type Attribution = (typeof ATTRIBUTIONS)[number];

/** By what an order was seen to be the streamer's own purchase (plan 13). */
export type AttributionReason = (typeof ATTRIBUTION_REASONS)[number];

/** The signs that can be told at once. A payout name may only match later (Creator Terms 8.3). */
const SIGNS = ['account', 'card', 'device', 'ip'] as const satisfies AttributionReason[];

/**
 * Decides whose sale a paid order is, and writes it down. The code on the order says it, unless the
 * buyer is the streamer themselves: then nobody earns on it, and the order keeps by what that was
 * seen (T53, Creator Terms 8.2). One sign is enough. People who live together share cards, devices
 * and addresses too, so a streamer may object, and a founder then sees the signs (8.4).
 *
 * If the buyer typed the code in, it is noted as well whether its streamer is live at the moment, on
 * anything, or was until shortly before: nothing can tell later (`fraud-flags.ts`). YouTube says for
 * certain only that a channel is live, and not since when it is not.
 *
 * In the caller's transaction, which holds the order. It is paid, and nobody has decided yet: since we
 * know of the payment, its code cannot have gone to another streamer (0007). Before that it can have, if
 * Stripe's word came late, and then the order is nobody's sale: it counts as one without a code.
 */
export async function attributeOrder(
  tx: postgres.TransactionSql,
  orderId: string,
  now: Date,
): Promise<Attribution> {
  /** Whether the streamer opened their dashboard from there in the days before the payment. */
  const seen = (kind: 'device' | 'ip', match: postgres.PendingQuery<postgres.Row[]>) => tx`EXISTS (
    SELECT FROM account_sightings s
    WHERE s.user_id = c.user_id AND s.kind = ${kind} AND ${match}
      -- A sighting has the time of the first one on its day (UTC), so the day is what counts.
      AND s.seen_at >= (date_trunc('day', o.paid_at AT TIME ZONE 'UTC')
                        - make_interval(days => ${OWN_PURCHASE.dashboardDays})) AT TIME ZONE 'UTC'
  )`;
  const [order] = await tx<
    ({ free: boolean; coded: boolean } & Record<(typeof SIGNS)[number], boolean | null>)[]
  >`
    SELECT o.price_cents = 0 AS free, c.id IS NOT NULL AS coded,
      o.buyer_user_id = c.user_id AS account,
      EXISTS (
        SELECT FROM orders own JOIN ${accountsOfCreators(tx)} theirs
          ON theirs.user_id = own.buyer_user_id
        WHERE theirs.creator_id = c.id AND own.id <> o.id
          AND own.card_fingerprint = o.card_fingerprint
          AND own.created_at >= o.paid_at - make_interval(months => ${OWN_PURCHASE.cardMonths})
      ) AS card,
      ${seen('device', tx`s.value_hash = o.device_id`)} AS device,
      ${seen('ip', tx`s.value_hash = ANY (array_prepend(o.ip_hmac, o.ip_hmac_earlier))`)} AS ip
    FROM orders o
    LEFT JOIN creator_codes k ON k.id = o.creator_code_id AND ${ofItsOwner(tx)}
    LEFT JOIN creators c ON c.id = k.creator_id
    WHERE o.id = ${orderId} AND o.paid_at IS NOT NULL
  `;
  if (!order) throw new Error('only a paid order is somebody’s sale');
  const signs = order.coded ? SIGNS.filter((sign) => order[sign]) : [];
  const attribution: Attribution = order.free
    ? 'free_copy'
    : !order.coded
      ? 'no_code'
      : signs.length > 0
        ? 'self_purchase'
        : 'credited';
  const reasons = attribution === 'self_purchase' ? signs : null;
  const justNow = new Date(now.getTime() - TYPED_FAR.hoursAfterStream * 3_600_000);
  await tx`
    UPDATE orders o SET attribution = ${attribution}, attribution_reasons = ${reasons}::text[],
      streamer_live = CASE WHEN o.code_source = 'typed' THEN EXISTS (
        SELECT 1 FROM live_status l JOIN creator_codes k ON k.creator_id = l.creator_id
        WHERE k.id = o.creator_code_id
          AND (l.is_live OR (l.platform = 'twitch' AND l.since > ${justNow}))
      ) END
    WHERE id = ${orderId}
  `;
  return attribution;
}
