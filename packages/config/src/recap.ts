/** The recap after a stream or a video (plan 9.10, T42, PROPOSED P31), beside `recap_max_per_day`. */
export const RECAP = {
  /** What it is compared with: their last streams before it, as many as this. */
  averageOver: 5,
  /** A video that came out longer ago than this before we found it gets none. */
  videoDays: 3,
  /**
   * An email may still tell of it for so long: one waits while they are live, and for the day after
   * the last one to be over. After that it is on their dashboard alone.
   */
  mailHours: 48,
  /** The most texts for missing links that one email has. The others go with the next. */
  links: 3,
} as const;
