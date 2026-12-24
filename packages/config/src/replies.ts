/**
 * Limits on the replies people send us (plan 11.3). The plan names none; these are safe defaults,
 * so they live here rather than in the agreed terms.
 */

/**
 * The replies from one address that are read in a day (24 hours). Nobody writes more by hand: past
 * it, two machines are most likely answering each other. Later ones are still stored, and still
 * stop our mail when they ask to.
 */
export const REPLIES_READ_PER_SENDER = 20;

/**
 * The replies from people we do not know that are read in a day, all together. An address that
 * takes replies is found by advertisers sooner or later, and a flood of them must neither cost
 * much nor bury what the founders have to read. Later ones are stored, unread.
 */
export const REPLIES_READ_FROM_STRANGERS = 50;

/**
 * The replies a week that Claude sorted and code dealt with, which come before a founder all the
 * same: a mistake that Claude is sure of shows nowhere else. No more than these are open at once.
 */
export const REPLY_CHECKS_A_WEEK = 5;
