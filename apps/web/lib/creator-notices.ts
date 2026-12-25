import { NOTICE_DAYS } from '@sp/config';
import type { AccountState, CreatorCase } from '@sp/db';
import {
  reviewDue,
  type AnnouncedClosing,
  type ClosingReason,
  type ReinstateReason,
  type ReviewWait,
  type SuspensionReason,
} from '@sp/domain';
import {
  closedNotice,
  closingNotice,
  closingOffNotice,
  reinstatedNotice,
  reviewEndNotice,
  reviewWaitNotice,
  secondAccountNotices,
  signInNotice,
  suspensionNotice,
  warningNotice,
  warningSettledNotice,
} from '@sp/emails';

/**
 * What a creator reads when a founder changes something about their account (Creator Terms 27 to 30).
 * The routes write it with the founder's words, and the page shows it with a slot for them, so both
 * are the same text. A day in it is counted from when it goes out.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

type Suspension = NonNullable<CreatorCase['suspension']>;

export const accountNotices = ({ origin, now }: { origin: string; now: Date }) => ({
  warned: (problem: string) => warningNotice({ problem, now, origin }),
  settled: (outcome: 'fixed' | 'dropped') => warningSettledNotice(outcome),
  /** `facts` is null for details that we keep back (27.8), here and where a review ends. */
  suspended: (reason: SuspensionReason, facts: string | null) =>
    suspensionNotice({ reason, facts, since: now, origin }),
  waits: (suspension: Suspension, waitsFor: ReviewWait, details: string) => {
    const waiting = { ...suspension, waits: { for: waitsFor, toldAt: now }, reviewedAt: null };
    return reviewWaitNotice({
      ...{ waitsFor, details, since: suspension.at, origin },
      nextBy: reviewDue(waiting) ?? now,
    });
  },
  reviewed: (reason: SuspensionReason, finding: string | null, { closed, held }: AccountState) =>
    reviewEndNotice({ reason, facts: finding, closed, held, origin }),
  reinstated: (why: ReinstateReason, { closed, held }: AccountState) =>
    reinstatedNotice({ why, closed, held }),
  closes: (reason: AnnouncedClosing, facts: string | null) =>
    closingNotice({
      reason,
      ...(facts ? { facts } : {}),
      closesOn: new Date(now.getTime() + NOTICE_DAYS.closing * DAY_MS),
      origin,
    }),
  staysOpen: (reason: AnnouncedClosing, { suspended }: AccountState) =>
    closingOffNotice({ suspended, toFix: reason === 'not_fixed' }),
  closed: (
    { cause, suspended }: { cause: ClosingReason | 'asked'; suspended: boolean },
    facts: string | null,
  ) => closedNotice({ reason: cause, suspended, ...(facts ? { facts } : {}), on: now, origin }),
  signIn: signInNotice,
  oneAccount: secondAccountNotices,
});

export type AccountNotices = ReturnType<typeof accountNotices>;
