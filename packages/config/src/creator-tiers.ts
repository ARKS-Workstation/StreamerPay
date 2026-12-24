/**
 * What makes a channel full tier (plan 9.2, PROPOSED P14), in days. The Creator Terms name both
 * numbers (clause 5.2), and `creator-tiers.test.ts` compares the two.
 */
export const FULL_TIER = {
  /** How old it is at least when it signs up. */
  channelAgeDays: 30,
  /** It had a stream or a video within this long. */
  activeWithinDays: 60,
} as const;
