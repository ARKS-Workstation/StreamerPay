/** What shows that a streamer's link works (plan 10.3, PROPOSED P18; 12.2, P27). */
export const LINK_EVIDENCE = {
  /** A visit still counts for a stream this long after it. */
  lateVisitHours: 2,
  /**
   * An address that opened the streamer's dashboard within this long is taken for theirs, and a
   * visit from it shows nothing. The Creator Terms name the number (36.3), and
   * `link-evidence.test.ts` compares the two.
   */
  ownAddressDays: 30,
} as const;
