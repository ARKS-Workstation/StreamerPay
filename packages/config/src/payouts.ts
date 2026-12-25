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

/** When somebody is reminded of a batch that waits (plan 5.7, 7.5; Creator Terms 15.2, 15.9). */
export const PAYOUT_WATCH = {
  /** The working days after the day a batch was prepared within which its money leaves our bank. */
  leavesWithinDays: 10,
  /** How many of them are left when the founders are reminded. */
  remindedDaysBefore: 3,
  /** The days after which a transfer that the bank has not confirmed is looked into. */
  confirmedWithinDays: 7,
  /**
   * How many streamers one batch pays when the founders are told to bring in a payout company. By
   * hand works up to about 50 (7.5), and it takes a while to set one up.
   */
  manyPayees: 40,
} as const;
