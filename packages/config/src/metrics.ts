/** The metrics on the console (plan 11.8, PROPOSED P32), by their number there. */
export const METRICS = {
  /** 1. Lead engagement: counted this many days from a lead's first email. */
  engagementDays: 14,
  /** How many weeks of first emails, and how many months of posting (5), the page goes back. */
  weeks: 12,
  months: 12,
} as const;
