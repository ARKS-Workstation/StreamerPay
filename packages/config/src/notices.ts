/**
 * The periods our notices speak of, in days (Creator Terms, sections 27 to 30 and 34; for whoever
 * has a game, the Game Licence, section 14).
 * They are the lawyer's text rather than plan section 2, so they live here; a test keeps them equal
 * to the clauses.
 */
export const NOTICE_DAYS = {
  /** 27.5: to fix a problem before we may suspend an account. */
  fix: 14,
  /**
   * 27.2: the next payout waits after new bank details (P10). 16.9: first ones count after as long
   * without the link being opened.
   */
  bankChange: 7,
  /** 16.9: a Twitch or Google account that first signed in within these days before makes a founder look. */
  bankWatch: 30,
  /** 27.12 (a) and (b): the review behind a hold or a suspension, and between two words about it. */
  review: 30,
  /** 27.12 (c): the most that a review takes, unless a law, an authority or a dispute stands in the way. */
  reviewLimit: 180,
  /** 28.3: our answer to an objection. */
  objection: 14,
  /** 29.2: before new terms start. */
  terms: 30,
  /** 29.5: before a lower commission rate starts. */
  lowerRate: 90,
  /** 30.10: before we close an account, unless a serious case was confirmed. */
  closing: 30,
  /** 34.8: after which a notice counts whose email did not arrive and that nobody opened. */
  unread: 30,
  /** 36.24: for an inviter to explain a match, before a founder voids the referral. */
  explain: 14,
  /** Game Licence 14.2: to put it right, or to object, before a licence ends. */
  licence: 14,
} as const;

/**
 * Payouts wait while more than this share of a creator's sales of the last days was disputed, and
 * at least this many of them (Creator Terms 27.2, P28).
 */
export const DISPUTE_HOLD = { percent: 1, days: 90, atLeast: 3 } as const;

/**
 * A dispute is about all that was left of a payment when it is about at least this much of it. A bank
 * reckons in the money of its card, at the rate of the day on which the buyer disputes, so what it takes
 * for a whole payment is mostly not what was paid, to the cent. An order is one game: whoever disputes
 * less than this disputes a part (P4).
 */
export const WHOLE_DISPUTE_PERCENT = 80;
