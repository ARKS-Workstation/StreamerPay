/**
 * YouTube's quota (plan 10.2): Google gives a project 10,000 units a day, and every call we make
 * costs one. When its audit has granted more (M4.18), this is the number to change.
 */
export const YOUTUBE_DAILY_UNITS = 10_000;

/** With this many used, the founders hear of it (plan 3.8). */
export const YOUTUBE_ALERT_UNITS = YOUTUBE_DAILY_UNITS * 0.8;

/**
 * Monitoring makes no more calls once this many are used. The rest is for the channel checks of
 * people who are signing up, which nothing may stop.
 */
export const YOUTUBE_MONITORING_UNITS = YOUTUBE_DAILY_UNITS * 0.9;

/** A Short is this long at most (plan 10.5, P19). */
export const SHORT_MAX_SECONDS = 180;
