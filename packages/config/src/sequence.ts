/**
 * The pre-engagement sequence's timing (plan 11.2, PROPOSED P21, T31): E1 goes on the lead's wave's
 * day 0 and E2 four days after E1. E3 has no date: it waits for a real new-value moment, the first
 * playtest or the launch (M3a.25, LG.4). Proposed defaults, so they live here rather than in the
 * agreed terms; `pre_engagement_max_emails` (T31) caps the steps.
 */
export const SEQUENCE_STEPS = {
  e1: { step: 1, dated: true },
  e2: { step: 2, dated: true },
  e3: { step: 3, dated: false },
} as const;

export type SequenceStepName = keyof typeof SEQUENCE_STEPS;

/** Days from E1 to E2 (P21: "E2 on day 4"). */
export const E2_AFTER_E1_DAYS = 4;

/** Days from E2 to E3 at the least, when the news is there already: no two emails in a row. */
export const E3_AFTER_E2_DAYS = 4;

/**
 * E3 is due to the leads of many waves at once, as soon as there is news. So that the lead-mail
 * subdomain keeps its reputation, it goes to this many an hour at most (plan 15, Launch gate).
 */
export const E3_PER_HOUR = 100;

/**
 * A playtest must run for this many days more for an E3 about it. A lead gets E3 once: one about a
 * playtest that is nearly over would be wasted, and theirs waits for better news.
 */
export const E3_NEEDS_DAYS_LEFT = 3;

/**
 * Waves (P21): weekly waves of 100 to 300 leads from the lead-mail subdomain, so the new domain's
 * reputation grows and each wave's results inform the next. A wave of fewer than 100 is allowed
 * only for the last leads waiting.
 */
export const WAVE_SIZE = { min: 100, max: 300 } as const;

/** Days from one wave's start to the next's (P21: weekly). */
export const WAVE_EVERY_DAYS = 7;

/**
 * A wave pauses itself when its bounces pass 3% or its complaints pass 0.1% of the leads it has
 * emailed (P21), in basis points.
 */
export const WAVE_PAUSE_BPS = { bounce: 300, complaint: 10 } as const;

/** How far ahead a wave may be scheduled, in days (a guard against a mistyped year). */
export const WAVE_AHEAD_DAYS = 56;

/**
 * When a wording does harm (P25): after at least this many emails, people unsubscribe or report
 * spam, or pause our emails, more than this many times as often as its step on average.
 */
export const VARIANT_HARM = { sends: 30, times: 2 } as const;
