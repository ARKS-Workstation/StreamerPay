/**
 * How long we keep what we store, in days (plan 10.2, 10.6, P20). The Privacy Policy promises each
 * of these (`content/legal/privacy.md`), and `retention.test.ts` compares the two: a period changes
 * in both, or in neither.
 */
export const RETENTION_DAYS = {
  /** Each visit through a streamer's link. How many there were is kept (`visit_totals`). */
  visits: 90,
  /** A crash report, with its log: the bucket's own rule deletes that (docs/infra.md). */
  crashReports: 90,
  /** What YouTube said of a channel or a video, since it last said so. */
  youTube: 30,
} as const;

/** At this age YouTube is asked again, which leaves more than a week to get an answer. */
export const YOUTUBE_REFRESH_DAYS = 20;
