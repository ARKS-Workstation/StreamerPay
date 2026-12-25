/** 13 months, at the shortest that they can be. */
const MONTHS_13 = 393;

/**
 * How long we keep what we store, in days (plan 10.2, 10.6, 17.2, P20). The Privacy Policy promises
 * each of these (`content/legal/privacy.md`), and `retention.test.ts` compares the two: a period
 * changes in both, or in neither. Those that a database function holds to are rows of
 * `retention_periods` too (migration 0210), which a test in @sp/db compares with these.
 */
export const RETENTION_DAYS = {
  /** Each visit through a streamer's link. How many there were is kept (`visit_totals`). */
  visits: 90,
  /** A crash report, with its log: the bucket's own rule deletes that (docs/infra.md). */
  crashReports: 90,
  /** What YouTube said of a channel or a video, since it last said so. */
  youTube: 30,
  /** What Twitch, YouTube and our email provider told us, once it was handled. */
  notices: 90,
  /** A session that ended. */
  sessions: 30,
  /** A YouTube channel check that nobody finished. */
  channelChecks: 7,
  /** Where a streamer opened their dashboard from: hashes of their networks and browsers. */
  sightings: 90,
  /** A notify-me sign-up that nobody confirmed. */
  unconfirmedSignups: 30,
  /** A confirmed one, after its launch email. */
  launchSignups: 90,
  /** The hash of the network that a notify-me sign-up came from. */
  signupNetworks: 90,
  /** A streamer from the form who has not joined, after our last email to them. */
  leads: 365,
  /** What somebody wrote to us, with our answer. */
  replies: 365,
  /** A conversation with a buyer, after its last message, with our answers. */
  support: 730,
  /** A streamer's sign-up that stopped before "I agree", since they last signed in. */
  unfinishedSignups: 90,
  /** An account made for a review copy, once the copy was taken back unused. */
  reviewAccounts: 30,
  /** What the founders decided about a case in their queue, */
  queueItems: 730,
  /** and about a streamer's account: a warning, a suspension, a closing. */
  accountCases: 730,
  /** The totals and milestones of a streamer's account that was closed. */
  closedCounts: 730,
  /** The hash of the network that an order came from. */
  orderNetworks: 90,
  /** An order's device, the country of its network, and the fingerprint of its card. */
  orderTraces: MONTHS_13,
  /** What Stripe told us of a payment, once it was handled. */
  paymentMessages: 90,
  /** What somebody downloaded, and when. */
  downloads: MONTHS_13,
  /** A play session with its minutes. How many there were is kept while they have the game. */
  playSessions: MONTHS_13,
  /** The devices, licence records, chapters and playtime of a game that somebody no longer has. */
  goneGames: 30,
} as const;

/**
 * What is left of an account after it was closed (policy 23.1): an email that had to go out after
 * that, something its owner wrote that nobody has answered yet, and their address once their last
 * payout has gone out, which can still come back. Under the 30 days that the policy promises, since
 * the job that deletes them may miss a day.
 */
export const CLOSED_ACCOUNT_DAYS = 25;

/** How long a backup can still hold what was deleted since it was taken (policy 20.3). */
export const BACKUP_DAYS = 90;

/** At this age YouTube is asked again, which leaves more than a week to get an answer. */
export const YOUTUBE_REFRESH_DAYS = 20;
