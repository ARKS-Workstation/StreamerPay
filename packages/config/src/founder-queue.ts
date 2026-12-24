/**
 * The founder queue's timing (plan 14.2, PROPOSED P36). Proposed defaults, so they live here rather
 * than in the agreed terms.
 */

/** A review-path refund that no founder decides in this many days is approved (P36 part 1). */
export const REFUND_REVIEW_DAYS = 3;

/**
 * The weekly digest goes out on Monday morning, 07:00 UTC, so the week starts with the queue. The
 * plan says weekly and names no day.
 */
export const FOUNDER_DIGEST = { isoWeekday: 1, hourUtc: 7 } as const;
