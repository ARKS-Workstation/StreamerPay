/**
 * The fraud rules (plan 13, PROPOSED P28). The Creator Terms name the first two numbers of
 * `REFUND_RATE` (21.3), and `fraud-rules.test.ts` compares them; for `DISPUTE_HOLD` see `notices.ts`.
 * The others are ours, since the plan leaves them open.
 */

/**
 * The overlay and the badge show no alert for a sale with a code of whose recent orders more than this
 * share was refunded, once it has so many. Recent are those of the last days, and the last ones however
 * old they are, if there were fewer.
 */
export const REFUND_RATE = { percent: 15, orders: 20, days: 30 } as const;

/**
 * When a code is typed in far from its streamer's streams and videos, as from a coupon site (T56). An
 * order is near one from an hour before a stream until a few hours after it, and for the first days of
 * a video, when most of its viewers come. A founder looks once there are so many far ones in a week,
 * and several times as many as in a usual week of theirs.
 */
export const TYPED_FAR = {
  hoursBeforeStream: 1,
  hoursAfterStream: 3,
  daysAfterVideo: 3,
  /** The days that are looked at, and the weeks before them that tell what is usual. */
  days: 7,
  usualWeeks: 8,
  atLeast: 10,
  timesUsual: 3,
  /** After a founder has decided, for so long nobody asks again. */
  quietDays: 30,
} as const;

/** So many purchases of a streamer's own in the last days go to a founder (plan 13, first row). */
export const OWN_PURCHASES_AGAIN = { atLeast: 2, days: 90 } as const;
