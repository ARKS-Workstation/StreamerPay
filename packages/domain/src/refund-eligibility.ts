import {
  REFUND_RULES,
  WITHDRAWAL_COUNTRIES,
  WITHDRAWAL_DAYS,
  type TermsSnapshot,
} from '@sp/config';

/**
 * Who gets their money back just for asking (plan 6.6, T22, PROPOSED P29; Refund Policy, clause
 * 6.1).
 *
 * - A buyer in the EU or the UK who can still withdraw by law, however long they have played.
 * - Within the window, somebody who never activated the game, or played it for less than the limit.
 *   The second needs word from every device that can play offline. Until we have it, the buyer is
 *   asked to open the game online, and after 48 hours a person looks. So one does when a device has
 *   told us of play that we could not count, and it may come to the limit with that.
 *
 * Anybody else is declined. They can still say that the game does not work, or that the law gives
 * them a refund: a person decides those requests, and nothing here applies to them.
 */
export type RefundEligibility = {
  /** When the buyer asked for this refund. The caller keeps it for as long as the request waits. */
  askedAt: Date;
} & (
  | { answer: 'refund'; reason: 'withdrawal' | 'never_activated' | 'little_played' }
  | {
      /** Open the game online once, then ask again. */
      answer: 'sync';
      reason: 'no_playtime' | 'not_synced';
      /** The devices to open it on. None when any will do. */
      installIds: string[];
      /** From here on a person looks, and the buyer has nothing more to do. */
      reviewAt: Date;
    }
  | { answer: 'review'; reason: 'no_playtime' | 'not_synced' | 'unclear_playtime' }
  | { answer: 'decline'; reason: 'too_late' | 'played_too_long' }
);

/** What the rules ask about an order that is paid, and neither refunded nor disputed. */
export interface RefundOrder {
  /** When payment was confirmed. */
  paidAt: Date;
  /** The terms it was placed under. */
  snapshot: Pick<TermsSnapshot, 'refund_window_days' | 'refund_max_play_minutes'>;
  /** The country it was taxed in, as an ISO code. */
  country: string;
  /** Where the buyer's days begin and end, as an IANA name. Null when nobody told us. */
  timeZone: string | null;
  /** When they ticked the box that lets the right to withdraw end with the download. */
  withdrawalConsentAt: Date | null;
  /** When the receipt that repeats it was sent. Without it the box has no effect. */
  consentConfirmedAt: Date | null;
  /** When they first got a link to the file. */
  downloadedAt: Date | null;
  /** When they first asked, if that request still waits for them. */
  askedAt: Date | null;
  /** Whether any device ever got a licence token for it. */
  activated: boolean;
  /**
   * The minutes our server counted, before they asked and from then on. Null when no device ever
   * told us of any play, which is not the same as none.
   */
  played: { before: number; since: number } | null;
  /**
   * The minutes that a device told us of and that did not count, because its clock was wrong or it
   * claimed the same hour twice.
   */
  refusedMinutes: number;
  /** Each device that holds a licence token it can still play offline with. */
  offlineDevices: readonly { installId: string; lastSeen: Date }[];
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The most that the clocks go back by, in any time zone. */
const CLOCKS_BACK = 2 * HOUR;

export function refundEligibility(order: RefundOrder, now: Date): RefundEligibility {
  const { refund_window_days: windowDays, refund_max_play_minutes: maxMinutes } = order.snapshot;
  if (!(windowDays > 0 && maxMinutes > 0)) throw new Error('the order has no refund terms');

  // What counts is when they first asked, unless that request has ended: a week without an answer.
  const first = order.askedAt;
  const waits = first !== null && now.getTime() < first.getTime() + REFUND_RULES.openDays * DAY;
  const firstAsked = waits ? first : now;
  if (canWithdraw(order, firstAsked)) {
    return { askedAt: firstAsked, answer: 'refund', reason: 'withdrawal' };
  }

  // Playing on for long ends it as well.
  const { before = 0, since = 0 } = order.played ?? {};
  const open = waits && since <= REFUND_RULES.playAfterAskingMinutes;
  const askedAt = open ? first : now;
  const minutes = open ? before : before + since;

  // Without their zone nobody knows whether the clocks changed: the last hour that can be counts.
  const windowEnds = refundWindowEnds(order).getTime() + (order.timeZone ? 0 : CLOCKS_BACK);
  if (askedAt.getTime() > windowEnds) {
    return { askedAt, answer: 'decline', reason: 'too_late' };
  }
  if (!order.activated) return { askedAt, answer: 'refund', reason: 'never_activated' };
  // More play can still come to light, but never less.
  if (minutes >= maxMinutes) return { askedAt, answer: 'decline', reason: 'played_too_long' };

  const syncedSince = now.getTime() - REFUND_RULES.syncedWithinHours * HOUR;
  const silent = order.offlineDevices.filter(({ lastSeen }) => lastSeen.getTime() < syncedSince);
  if (order.played && silent.length === 0) {
    // The buyer can do nothing about it by then: we have what the device had to say.
    return minutes + order.refusedMinutes >= maxMinutes
      ? { askedAt, answer: 'review', reason: 'unclear_playtime' }
      : { askedAt, answer: 'refund', reason: 'little_played' };
  }
  const reason = order.played ? 'not_synced' : 'no_playtime';
  const reviewAt = new Date(askedAt.getTime() + REFUND_RULES.reviewAfterHours * HOUR);
  if (now >= reviewAt) return { askedAt, answer: 'review', reason };
  const installIds = silent.map(({ installId }) => installId);
  return { askedAt, answer: 'sync', reason, installIds, reviewAt };
}

/**
 * Whether the buyer can still withdraw by law (`content/legal/withdrawal.md`, section 5): to the end
 * of the 14th day after the order, and no longer than to the download if they agreed to that at
 * checkout and the receipt said so. Where the law gives longer, a person decides.
 */
function canWithdraw(order: RefundOrder, askedAt: Date): boolean {
  if (!WITHDRAWAL_COUNTRIES.has(order.country)) return false;
  if (order.withdrawalConsentAt && order.consentConfirmedAt && order.downloadedAt) return false;
  const ends = order.timeZone
    ? dayBegins(order.paidAt, WITHDRAWAL_DAYS + 1, order.timeZone)
    : // In no time zone does that day end later.
      order.paidAt.getTime() + (WITHDRAWAL_DAYS + 1) * DAY + CLOCKS_BACK;
  return askedAt.getTime() < ends;
}

/**
 * The window ends at the time of day at which it began (Refund Policy 3.2). When the clocks change
 * in between, that is an hour more or less than full days of 24 hours, and the later one counts.
 * Without a zone it is full days, for a page to show. Somebody who asks a little later than that may
 * still be in time, and `refundEligibility` takes it so.
 */
export function refundWindowEnds({
  paidAt,
  snapshot,
  timeZone,
}: Pick<RefundOrder, 'paidAt' | 'snapshot' | 'timeZone'>): Date {
  const days = snapshot.refund_window_days;
  const fullDays = paidAt.getTime() + days * DAY;
  if (!timeZone) return new Date(fullDays);
  const intoTheDay = paidAt.getTime() - dayBegins(paidAt, 0, timeZone);
  return new Date(Math.max(fullDays, dayBegins(paidAt, days, timeZone) + intoTheDay));
}

/** When a day begins in a time zone: the one that is `later` days after the day of `at`. */
function dayBegins(at: Date, later: number, timeZone: string): number {
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const wanted = new Date(Date.parse(day.format(at)) + later * DAY);
  const name = wanted.toISOString().slice(0, 10);
  // Clocks are at most 14 hours ahead of UTC and 12 behind, by whole quarters of an hour.
  let begins = wanted.getTime() - 14 * HOUR;
  while (day.format(begins) < name) begins += HOUR / 4;
  return begins;
}
