/**
 * The stream overlay's timing (plan 9.7, design 8.3). The api, the overlay's own page and the
 * dashboard read these. The numbers without a source in the plan are proposed defaults, recorded in
 * docs/PROGRESS.md for owner sign-off.
 */

/**
 * How often an overlay asks what is new (plan 9.7: "every 5-10 seconds"): at first and after news
 * the shorter, and a second longer each time there is none.
 */
export const OVERLAY_POLL_SECONDS = { min: 5, max: 10 } as const;

/** How long one answer about a streamer is given to whoever asks for the same (plan 9.7). */
export const OVERLAY_ANSWER_SECONDS = 1;

/** The longest an overlay waits between two tries while it cannot reach us. */
export const OVERLAY_RETRY_SECONDS = 60;

/** How long a ticket lets an overlay ask. It gets a new one well before that. */
export const OVERLAY_TICKET_MINUTES = 30;

/**
 * How old a ticket may be when its overlay comes back for a new one: a computer that was away for
 * less than this carries on by itself, as long as its address has not been changed.
 */
export const OVERLAY_TICKET_RENEW_DAYS = 30;

/**
 * An alert says that somebody "just got" a game, so nobody hears of a sale that is older than this:
 * an overlay that was offline counts what it missed and shows none of it.
 */
export const OVERLAY_FRESH_SECONDS = 120;
