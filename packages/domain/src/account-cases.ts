import { NOTICE_DAYS } from '@sp/config';

import { noticeStart, type NoticeDelivery } from './notices';

/**
 * A case about a streamer's account (Creator Terms 27.5 to 27.14, 30.10; plan 14.2): one problem,
 * from the warning, over a suspension and its review, to how it ended. A founder decides each step.
 * What follows from the days alone is here: how long somebody has to fix something, when we have to
 * be done, and what the case asks of us now.
 */

/** Why we suspend an account (27.6). */
export const SUSPENSION_REASONS = ['not_fixed', 'fraud', 'law', 'age'] as const;
export type SuspensionReason = (typeof SUSPENSION_REASONS)[number];

/** Why we close one with 30 days' notice (30.10 (a) and (c)). */
export const ANNOUNCED_CLOSINGS = [
  'program_ends',
  'law',
  'bank',
  'card_processor',
  'not_fixed',
] as const;
export type AnnouncedClosing = (typeof ANNOUNCED_CLOSINGS)[number];

/** Why we close one at all. The last goes at once, after a review has confirmed it (30.10 (b)). */
export const CLOSING_REASONS = [...ANNOUNCED_CLOSINGS, 'serious_case'] as const;
export type ClosingReason = (typeof CLOSING_REASONS)[number];

/** Whom a review may wait for beyond its 30 days (27.12 (b)). */
export const REVIEW_WAITS = ['streamer', 'bank', 'card_processor', 'authority'] as const;
export type ReviewWait = (typeof REVIEW_WAITS)[number];

/** How a suspension ends well (27.14, 3.7 (c)), by what it was for. */
export const REINSTATED_FOR = {
  not_fixed: ['fixed', 'nothing_wrong'],
  fraud: ['nothing_wrong', 'fixed'],
  law: ['law_over', 'nothing_wrong'],
  age: ['old_enough', 'nothing_wrong'],
} as const satisfies Record<SuspensionReason, readonly string[]>;
export type ReinstateReason = (typeof REINSTATED_FOR)[SuspensionReason][number];

/** How a case ended. */
export const CASE_OUTCOMES = [
  /** They fixed what we warned them about. */
  'fixed',
  /** We took it back: a warning without a reason, or a closing that does not happen. */
  'dropped',
  /** The suspension ended, and the account works again. */
  'lifted',
  /** The account was closed. */
  'closed',
] as const;
export type CaseOutcome = (typeof CASE_OUTCOMES)[number];

export interface AccountCase {
  openedAt: Date;
  /** What we asked them to fix, in the words they read. */
  warning: { problem: string; delivery: NoticeDelivery } | null;
  suspension: {
    at: Date;
    reason: SuspensionReason;
    /** What it is based on. */
    facts: string;
    /** They were told only that there are details we keep back (27.8). */
    withheld: boolean;
    /** Whom the review waits for, and when we last told them so. */
    waits: { for: ReviewWait; toldAt: Date } | null;
    /**
     * When the review was finished and the problem confirmed, so that their payouts go on (27.10).
     * For somebody who is too young it is when a parent agreed (3.7 (b)).
     */
    reviewedAt: Date | null;
    /** What the review found, or what the parent sent us. */
    finding: string | null;
  } | null;
  /** A closing that we announced. */
  closing: { reason: AnnouncedClosing; delivery: NoticeDelivery } | null;
  /** When a founder last did something about it, or looked at it. */
  lookedAt: Date;
  ended: { at: Date; outcome: CaseOutcome } | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const after = (at: Date, days: number) => new Date(at.getTime() + days * DAY_MS);

/** The day a warning gives them to fix it (27.5); null while the notice has not reached them (34.8). */
export function fixBy(warning: NoticeDelivery, now: Date): Date | null {
  const start = noticeStart(warning, now);
  return start && after(start, NOTICE_DAYS.fix);
}

/**
 * From when that day is over, and we may suspend them: a day later, since it is theirs to its end,
 * wherever they live.
 */
export function fixOver(warning: NoticeDelivery, now: Date): Date | null {
  const day = fixBy(warning, now);
  return day && after(day, 1);
}

/** The first day on which an announced closing may happen (30.10, 34.8). */
export function closesOn(closing: NoticeDelivery, now: Date): Date | null {
  const start = noticeStart(closing, now);
  return start && after(start, NOTICE_DAYS.closing);
}

type Suspension = NonNullable<AccountCase['suspension']>;

/** The day on which a review has to be over in any case (27.12 (c)). */
export const reviewLimit = ({ at }: Pick<Suspension, 'at'>): Date =>
  after(at, NOTICE_DAYS.reviewLimit);

/** Whether a review may wait for this one after that day: a law or a dispute stands in the way. */
export const mayWaitLonger = (wait: ReviewWait): boolean =>
  wait === 'authority' || wait === 'card_processor';

/**
 * When we have to be done with a review, or tell them again what we wait for (27.12); null when
 * nothing is under review: it is over, or they are too young (27.12 (d)).
 */
export function reviewDue(suspension: Suspension): Date | null {
  const { at, reason, waits, reviewedAt } = suspension;
  if (reviewedAt || reason === 'age') return null;
  const next = after(waits?.toldAt ?? at, NOTICE_DAYS.review);
  const last = reviewLimit(suspension);
  return waits && mayWaitLonger(waits.for) ? next : next < last ? next : last;
}

/** Where a case stands, and what it asks of us. */
export type CaseStep =
  /** They have until this day to fix it; null while our notice has not reached them. */
  | { step: 'fix'; until: Date | null }
  /** That day has passed: did they fix it? */
  | { step: 'fix_over'; since: Date }
  /** Suspended. We have to be done with the review, or write to them, by this day. */
  | { step: 'review'; due: Date }
  /** Suspended until they are old enough. */
  | { step: 'too_young'; paid: boolean }
  /** Suspended, and the review confirmed the problem: they fix it, or we close the account. */
  | { step: 'confirmed'; since: Date }
  /** It closes on this day; null while our notice has not reached them. */
  | { step: 'closing'; on: Date | null }
  /** That day has come. */
  | { step: 'closing_due'; since: Date }
  | { step: 'ended'; at: Date; outcome: CaseOutcome };

export function caseStep(one: AccountCase, now: Date): CaseStep {
  const { warning, suspension, closing, ended } = one;
  if (ended) return { step: 'ended', ...ended };
  if (closing) {
    const on = closesOn(closing.delivery, now);
    return on && on <= now ? { step: 'closing_due', since: on } : { step: 'closing', on };
  }
  if (suspension) {
    const { reason, reviewedAt } = suspension;
    if (reason === 'age') return { step: 'too_young', paid: reviewedAt !== null };
    if (reviewedAt) return { step: 'confirmed', since: reviewedAt };
    return { step: 'review', due: reviewDue(suspension) ?? now };
  }
  const over = warning && fixOver(warning.delivery, now);
  if (over && over <= now) return { step: 'fix_over', since: over };
  return { step: 'fix', until: warning && fixBy(warning.delivery, now) };
}

/** The day that a step is about; null while it is not known yet. */
export function stepDay(step: CaseStep): Date | null {
  switch (step.step) {
    case 'fix':
      return step.until;
    case 'review':
      return step.due;
    case 'closing':
      return step.on;
    case 'ended':
      return step.at;
    case 'fix_over':
    case 'confirmed':
    case 'closing_due':
      return step.since;
    case 'too_young':
      return null;
  }
}

/** The Monday that a week begins with, UTC. */
const monday = (now: Date): Date => {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day;
};

/** Days before a review has to be over at which a founder is told, once each. */
const DEADLINE_DAYS = [7, 1, 0] as const;

/**
 * What the founder queue should hold about a case: that a review has to be over within a week, or
 * that the case waits for one of us. An open case comes up every week (27.3), but for one that only
 * a day or a birthday can move. Null when a founder has dealt with it since.
 */
export function caseLook(one: AccountCase, now: Date): 'deadline' | 'look' | null {
  const { lookedAt } = one;
  const state = caseStep(one, now);
  switch (state.step) {
    case 'ended':
    case 'fix':
    case 'too_young':
      return null;
    case 'closing':
      // They can still fix this one before the day comes.
      if (one.closing?.reason !== 'not_fixed') return null;
      return lookedAt < monday(now) ? 'look' : null;
    case 'review': {
      const told = DEADLINE_DAYS.map((days) => after(state.due, -days)).filter((at) => at <= now);
      if (told.some((at) => lookedAt < at)) return 'deadline';
      return lookedAt < monday(now) ? 'look' : null;
    }
    case 'fix_over':
    case 'closing_due':
    case 'confirmed':
      return lookedAt < state.since || lookedAt < monday(now) ? 'look' : null;
  }
}
