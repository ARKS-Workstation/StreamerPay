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
