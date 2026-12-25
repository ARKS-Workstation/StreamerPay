/**
 * What we promise a buyer about help and about their games (Buyer Terms 3.1, 12.6, 12.8, 19.4 and
 * 19.5). They are the lawyer's text rather than plan section 2, so they live here; the help pages
 * and the support inbox read them, and a test keeps them equal to the clauses.
 */

/** 19.4 and 19.5: in how many days we answer a message, and a complaint. */
export const SUPPORT_DAYS = { answer: 7, complaint: 14 } as const;

/** 3.1: how old a buyer has to be. */
export const BUYER_MIN_AGE = 18;

/**
 * 12.6: for how many years after a sale, at the least, a game can be downloaded and activated; and
 * 12.8: how many days before the end we say so.
 */
export const GAME_KEPT = { years: 2, noticeDays: 90 } as const;
