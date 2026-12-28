import { readOrderSnapshot, type RefundEligibility, type RefundOrder } from '@sp/domain';
import type postgres from 'postgres';

import { receiptSentAt } from './receipts';
import { refundPlay } from './refund-play';

/**
 * An order as the refund rules ask about it (`refundEligibility` in @sp/domain, plan 6.6). Null for
 * one that is not paid, or whose money went back or is in dispute: the rules say nothing about it.
 * `askedAt` is when the buyer first asked, if a request of theirs still waits for them.
 */
export async function refundOrder(
  sql: postgres.Sql | postgres.TransactionSql,
  orderId: string,
  {
    askedAt = null,
    timeZone,
    now = new Date(),
  }: { askedAt?: Date | null; timeZone: string | null; now?: Date },
): Promise<RefundOrder | null> {
  const [row] = await sql<
    {
      entitlementId: string | null;
      paidAt: Date;
      country: string | null;
      withdrawalConsentAt: Date | null;
      consentConfirmedAt: Date | null;
      downloadedAt: Date | null;
      snapshot: unknown;
    }[]
  >`
    SELECT e.id AS "entitlementId", o.paid_at AS "paidAt", o.tax_country AS country,
           o.withdrawal_consent_at AS "withdrawalConsentAt",
           -- The receipt repeats it, which the law asks for (Withdrawal Wording 5.8).
           ${receiptSentAt(sql)} AS "consentConfirmedAt",
           (SELECT min(d.created_at) FROM downloads d WHERE d.entitlement_id = e.id)
             AS "downloadedAt",
           o.snapshot
    FROM orders o LEFT JOIN entitlements e ON e.order_id = o.id
    WHERE o.id = ${orderId} AND o.status = 'paid'
  `;
  if (!row) return null;
  const { entitlementId, country, snapshot, ...order } = row;
  const placed = readOrderSnapshot(snapshot);
  const play = entitlementId ? await refundPlay(sql, entitlementId, askedAt, now) : null;
  return {
    ...order,
    ...(play ?? { activated: false, played: null, refusedMinutes: 0, offlineDevices: [] }),
    // Unknown is no country with a right to withdraw, and a person decides what the law adds.
    country: country ?? '',
    snapshot: {
      refund_window_days: placed.refundWindowDays,
      refund_max_play_minutes: placed.refundMaxPlayMinutes,
    },
    timeZone,
    askedAt,
  };
}

/** What the refund rules say about an order, for a founder. */
export const BY_THE_RULES = {
  withdrawal: 'Yes: they can still withdraw by law',
  never_activated: 'Yes: in time, and never activated',
  little_played: 'Yes: in time, and played for less than the limit',
  sync: 'Not yet: the game has to go online once, so that we see how long it was played',
  no_playtime: 'A person decides: we have no playtime for it',
  not_synced: 'A person decides: a device has not told us how long it was played',
  unclear_playtime: 'A person decides: a device told us of play that we could not count',
  too_late: 'No: too late',
  played_too_long: 'No: played for too long',
} as const;

/** The word for it in `BY_THE_RULES`. */
export const ruleSays = (says: RefundEligibility): keyof typeof BY_THE_RULES =>
  says.answer === 'sync' ? says.answer : says.reason;

/** The minutes that a device told us of and that did not count, for a founder. */
export const notCounted = (minutes: number): string =>
  `${minutes} minutes, by a clock that was wrong`;
