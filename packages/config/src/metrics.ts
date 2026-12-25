/** The metrics on the console (plan 11.8, PROPOSED P32), by their number there. */
export const METRICS = {
  /** 1. Lead engagement: counted this many days from a lead's first email. */
  engagementDays: 14,
  /** 2. Activation: this many days from their code, or from the first build that anybody could play. */
  activationDays: 30,
  /** 3. First conversion: this many days from the activation. */
  conversionDays: 14,
  /** 4. Repeat sellers: this many days from their first sale. */
  repeatDays: 60,
  /** How many weeks of first emails, and how many months of the others, the pages go back. */
  weeks: 12,
  months: 12,
} as const;

/** Who sells again (plan 11.7 S7, PROPOSED P32), after the first stream or video that sold. */
export const REPEAT_SELLER = {
  /** The next one begins at least so many days after it. */
  gapDays: 7,
  /** A sale belongs to a stream or a video for so many days from its beginning. */
  saleDays: 7,
} as const;
