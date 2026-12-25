import { NOTICE_DAYS } from '@sp/config';

/**
 * Notices about our terms and somebody's account (Creator Terms 26.1 (d), 34.6): each goes out by
 * email and stands on their dashboard, whatever they have turned off.
 */
export const NOTICE_KINDS = [
  'terms',
  'hold',
  'warning',
  'suspension',
  'closing',
  /** How a review goes on, or that something is settled. */
  'review',
  /** How they sign in was changed for them (4.8, 4.10). */
  'sign_in',
  /** Their code is another one now (6.8). */
  'code',
  /** A payout that did not arrive. */
  'payout',
] as const;

export type NoticeKind = (typeof NOTICE_KINDS)[number];

/** A notice as it is emailed and as the dashboard shows it. */
export interface NoticeText {
  kind: NoticeKind;
  /** One line: the email's subject, and the notice's title. */
  subject: string;
  /** Plain text; an empty line starts a paragraph. */
  body: string;
}

/** What is known about how a notice reached somebody. */
export interface NoticeDelivery {
  createdAt: Date;
  /** When its email went; null while it waits, and for one that was never sent. */
  emailedAt: Date | null;
  /** We know that the email did not reach them: it bounced, or our own block stopped it. */
  undelivered: boolean;
  /** When their dashboard first showed it. */
  shownAt: Date | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const UNREAD_MS = NOTICE_DAYS.unread * DAY_MS;

/**
 * When a period that begins with a notice begins (Creator Terms 34.8): the day we emailed it. If we
 * know that the email did not reach them, it is the day they next opened their dashboard, or 30
 * days after the email if they do not open it before then. Null while neither has come.
 */
export function noticeStart(delivery: NoticeDelivery, now: Date): Date | null {
  const { createdAt, emailedAt, undelivered, shownAt } = delivery;
  if (!undelivered) return emailedAt;
  const latest = new Date((emailedAt ?? createdAt).getTime() + UNREAD_MS);
  if (shownAt && shownAt < latest) return shownAt;
  return latest <= now ? latest : null;
}

/**
 * How long before it starts a new version of the Creator Terms is announced: as usual (29.2), longer
 * for a lower commission rate (29.5), or sooner, since it only helps them or the law asks for it
 * (29.3).
 */
export const TERMS_RULES = ['usual', 'lower_rate', 'better_for_you', 'law'] as const;

export type TermsRule = (typeof TERMS_RULES)[number];

export const TERMS_NOTICE_DAYS: Readonly<Record<TermsRule, number>> = {
  usual: NOTICE_DAYS.terms,
  lower_rate: NOTICE_DAYS.lowerRate,
  better_for_you: 0,
  law: 0,
};

/**
 * The first day, in UTC, that a version announced at `now` can start on (`2027-03-01`). The days of
 * notice are whole ones, and one more is for the emails to go out in.
 */
export function earliestTermsStart(rule: TermsRule, now: Date): string {
  const days = TERMS_NOTICE_DAYS[rule];
  const first = new Date(now.getTime() + (days === 0 ? 0 : days + 2) * DAY_MS);
  return first.toISOString().slice(0, 10);
}
