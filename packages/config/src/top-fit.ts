/**
 * Which creators are offered a call with a founder (plan 9.1, T35, PROPOSED P35): full tier, and
 * either of these.
 */
export const TOP_FIT = {
  /** Followers on Twitch, or subscribers on YouTube, of one of their channels. */
  followers: 1_000,
  /** Viewers on average, over their streams of our games. */
  viewers: 50,
} as const;
