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

/**
 * Which creators get a free `creator` copy of every game (plan 4.1, 9.2): only those of the full tier,
 * or every one whose account works, as the plan says. An owners' question (docs/PROGRESS.md).
 *
 * On Twitch an account is its own channel, so "every creator" is anybody who makes a Twitch account,
 * agrees to the terms and streams nothing: all three games for nothing, instead of buying them. The
 * full tier asks for a channel that is 30 days old and was active in the last 60. Whoever has a copy
 * keeps it if their tier falls, whoever reaches the full tier gets theirs then, and a founder can give
 * anybody a review copy.
 */
export const CREATOR_COPIES_FOR: 'full_tier' | 'every_creator' = 'full_tier';
