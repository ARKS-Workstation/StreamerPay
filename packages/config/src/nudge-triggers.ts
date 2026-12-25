/**
 * When we write to a streamer by ourselves, beside a link that is missing (plan 11.4, T33). The
 * message gate decides each time whether it goes.
 */

/** A series that came to a stop (PROPOSED P24). */
export const SERIES_STALL = {
  /** Streams or videos of one game that make a series. One in which it ends is enough. */
  contents: 2,
  /** Nothing of ours for so long, or for so many times their usual gap, whichever is longer. */
  quietDays: 14,
  usualGaps: 2,
} as const;

/** Streams or videos of a game that is on sale, and nobody has bought it yet. */
export const NO_SALE = {
  contents: 3,
  /** Since the last of them ended: a sale can come hours after a stream. */
  settledHours: 24,
} as const;

/** While the gate has something against it, it is offered again every day, for so long. */
export const NUDGE_OFFER_DAYS = 30;
