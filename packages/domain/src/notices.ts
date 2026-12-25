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

const UNREAD_MS = NOTICE_DAYS.unread * 24 * 60 * 60 * 1000;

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
