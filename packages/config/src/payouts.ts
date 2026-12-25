/**
 * What the payout rules go by besides the terms T25 and T26 (plan 7.1).
 */

/**
 * A first payout needs sales from 3 different buyers. Once this long has passed since a streamer's
 * first sale cleared, a founder can check the sales by hand instead (Creator Terms 14.7).
 */
export const BUYERS_BY_HAND_AFTER_DAYS = 90;

/** Payout minimums that applied once, and when they were raised. */
export interface EarlierPayoutMinimums {
  until: Date;
  firstPayoutMinCents: number;
  payoutMinCents: number;
}

/**
 * Raise `first_payout_min_cents` or `payout_min_cents` in the terms, and what they were goes here,
 * the oldest first: a balance that had reached the old minimum by then is still paid by it (Creator
 * Terms 29.6). `payouts.test.ts` fails without the entry.
 */
export const EARLIER_PAYOUT_MINIMUMS: readonly EarlierPayoutMinimums[] = [];
