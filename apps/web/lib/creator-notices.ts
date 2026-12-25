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
  codeMovedNotice,
  codeReceivedNotice,
  flagsClearedNotice,
  nameSales,
  referralGivenNotice,
  referralTakenNotice,
  referralVoidedNotice,
  reinstatedNotice,
  reviewEndNotice,
  reviewWaitNotice,
  salesCreditedNotice,
  salesTakenBackNotice,
  secondAccountNotices,
  signInNotice,
  suspensionNotice,
  warningNotice,
  warningSettledNotice,
  type NoSale,
  type OnePerson,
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
  /** Who invited a streamer is corrected: for who counts from now on, and who did (36.10). */
  referral: { given: referralGivenNotice(), taken: referralTakenNotice({ origin }) },
  /** An inviter and the streamer they invited are one person (36.24). */
  onePerson: (by: OnePerson) => referralVoidedNotice({ by, origin }),
  /** A code goes to the channel whose name it is: for who had it, and who gets it (6.7, 6.8). */
  codeMoved: (was: string, left: { code: string; isNew: boolean; works: boolean }) =>
    codeMovedNotice({ was, ...left, origin }),
  codeReceived: (code: string) => codeReceivedNotice({ code }),
  /** What we had confirmed about them was wrong (28.4). */
  flagsCleared: flagsClearedNotice(),
  /** Sales that we had kept from them count after all, or do not any more (8.4, 8.6). */
  salesCredited: (sales: Parameters<typeof nameSales>[0]) => salesCreditedNotice(nameSales(sales)),
  salesTakenBack: (why: NoSale) => (sales: Parameters<typeof nameSales>[0]) =>
    salesTakenBackNotice({ ...nameSales(sales), why, origin }),
});

export type AccountNotices = ReturnType<typeof accountNotices>;
