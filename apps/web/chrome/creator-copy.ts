import { NOTICE_DAYS } from '@sp/config';
import type {
  AccountProblem,
  AccountNotice,
  CreatorCase,
  CreatorProfile,
  CreatorStanding,
  CreatorTier,
  HoldReason,
} from '@sp/db';
import {
  fixBy,
  reviewLimit,
  type AnnouncedClosing,
  type CaseOutcome,
  type CaseStep,
  type ReinstateReason,
  type ReviewWait,
  type SuspensionReason,
} from '@sp/domain';
import type { OnePerson } from '@sp/emails';
import type { StatusTone } from '@sp/ui/components';

/**
 * A creator's account in words for the console (plan 14.2; Creator Terms 27, 28 and 30): where it
 * stands, what its cases wait for, and why a change could not be made. What the creator reads is in
 * `@sp/emails`.
 */

/** Writes a day or a moment the way the founder reads it. */
type Written = (at: Date) => string;

export const STANDING: Readonly<Record<CreatorStanding, { label: string; tone: StatusTone }>> = {
  open: { label: 'Open', tone: 'success' },
  joining: { label: 'Signing up', tone: 'info' },
  suspended: { label: 'Suspended', tone: 'danger' },
  closed: { label: 'Closed', tone: 'neutral' },
};

export const TIER_NAMES: Readonly<Record<CreatorTier, string>> = {
  full: 'Full',
  limited: 'Limited',
};

export const PLATFORM_NAMES = { twitch: 'Twitch', youtube: 'YouTube', google: 'Google' } as const;

/** Why an account is suspended, for the list of reasons and for the case. */
export const SUSPENDED_FOR: Readonly<Record<SuspensionReason, { label: string; says: string }>> = {
  not_fixed: {
    label: 'They didn’t fix it, or did it again',
    says: 'Only after we asked them to fix it (Creator Terms 27.5).',
  },
  fraud: {
    label: 'Fraud or another serious case',
    says: 'Fraud, false sales, bots, spam, impersonation, or promotion next to hateful or violent content (Creator Terms 27.7).',
  },
  law: {
    label: 'The law requires it',
    says: 'A law, a court or an authority asks for it.',
  },
  age: {
    label: 'They are too young',
    says: 'It ends when they are old enough. We pay them once a parent or guardian agrees in writing (Creator Terms 3.7).',
  },
};

export const CLOSING_FOR: Readonly<Record<AnnouncedClosing, string>> = {
  program_ends: 'We end the whole program',
  law: 'A law no longer lets us keep it open',
  bank: 'Our bank no longer lets us keep it open',
  card_processor: 'Our card processor no longer lets us keep it open',
  not_fixed: 'They didn’t fix what it is suspended for',
};

export const WAITS_FOR: Readonly<Record<ReviewWait, string>> = {
  streamer: 'them',
  bank: 'a bank',
  card_processor: 'our card processor',
  authority: 'an authority',
};

export const REINSTATED: Readonly<Record<ReinstateReason, { label: string; says: string }>> = {
  fixed: { label: 'They fixed the problem', says: 'They read that they fixed it.' },
  nothing_wrong: {
    label: 'They did nothing wrong',
    says: 'They read that our review found nothing, and that we’re sorry.',
  },
  law_over: {
    label: 'Nobody requires it any more',
    says: 'The law, the court or the authority no longer asks for it.',
  },
  old_enough: {
    label: 'They are old enough now',
    says: 'Only once they have agreed to our terms again, in writing.',
  },
};

const HOLDS: Readonly<Record<HoldReason, string>> = {
  radar_elevated: 'a payment looked risky',
  partial_refund: 'part of a payment was refunded',
  partial_dispute: 'part of a payment is disputed',
  refund_pending: 'a payment is being refunded',
  stolen_card: 'a card was probably stolen',
  fraud_review: 'we look into signs of fraud',
  dispute_rate: 'too many of their sales were disputed',
  bank_change: 'their bank details are new',
  sanctions_match: 'their name is on a sanctions list',
  details_check: 'their bank details may not be theirs',
  tax_information: 'we need tax information from them',
  suspension: 'the account is suspended',
};

/** What becomes of their payouts now. */
export function payoutWords(holds: CreatorProfile['holds'], date: Written): string {
  if (holds.length === 0) return 'They go out as usual';
  return `On hold: ${holds
    .map(({ reason, since }) => `${HOLDS[reason]} (since ${date(since)})`)
    .join('; ')}`;
}

/** Who closed an account, and whether its owner can come back (30.7). */
export function closureWords({
  at,
  cause,
  mayReturn,
}: NonNullable<CreatorProfile['closure']>): (date: Written) => string {
  const who =
    cause === 'asked'
      ? 'They closed it, or asked us to'
      : cause === 'unfinished'
        ? 'They never finished signing up'
        : `We closed it. ${
            cause === 'serious_case' ? 'A review confirmed a serious case' : CLOSING_FOR[cause]
          }`;
  const back =
    cause === 'unfinished'
      ? 'Whoever signs in again starts over.'
      : cause === 'asked' || mayReturn
        ? 'They can come back: they sign in, and agree to the terms again.'
        : 'They can’t come back unless one of us lets them.';
  return (date) => `${who}, on ${date(at)}. ${back}`;
}

/** What a referral stands for: whether the inviter's 5% goes to them. */
export function referralWords({
  counts,
  voided,
  ended,
  corrected,
}: NonNullable<CreatorProfile['referral']>): string {
  const now = voided
    ? 'Void: a founder found that they are one person.'
    : ended
      ? 'It doesn’t count while the inviter’s account is closed.'
      : counts
        ? 'It counts.'
        : 'It counts once both have agreed to the terms.';
  return corrected ? `${now} A founder corrected it.` : now;
}

const SHARED = 'Families and streaming partners can share this, so it is no proof by itself.';

/** What shows that an inviter and the streamer they invited are one person (Creator Terms 36.20). */
export const SHOWS_ONE_PERSON: Readonly<Record<OnePerson, { label: string; says: string }>> = {
  told: {
    label: 'They told us themselves',
    says: 'Two accounts of one person who wrote to us (Creator Terms 4.10).',
  },
  bank_account: { label: 'The same bank account', says: '' },
  card: { label: 'The same card', says: '' },
  bank_account_alike: {
    label: 'The same end of the bank account number',
    says: 'It can be one account that was given in two ways, or two accounts that end alike by chance.',
  },
  payout_name: { label: 'The same payout name', says: SHARED },
  device: { label: 'The same device', says: SHARED },
  ip: { label: 'The same internet address', says: SHARED },
};

/** Whom they invited, as far as it counts (plan section 12: one level). */
export function invitedWords({ joined, active }: CreatorProfile['invited']): string {
  if (joined === 0) return 'Nobody yet';
  const streamers = joined === 1 ? '1 streamer' : `${joined} streamers`;
  if (active === 0) return `${streamers}, not active yet`;
  return active === joined ? `${streamers}, active` : `${streamers}, ${active} of them active`;
}

/** How a case ended. */
const ENDED: Readonly<Record<CaseOutcome, { label: string; tone: StatusTone; says: string }>> = {
  fixed: { label: 'Fixed', tone: 'success', says: 'They fixed it' },
  dropped: { label: 'Taken back', tone: 'neutral', says: 'We took it back' },
  lifted: { label: 'Lifted', tone: 'success', says: 'The suspension ended' },
  closed: { label: 'Closed', tone: 'neutral', says: 'The account was closed' },
};

/** What a case is about, in a line. */
export function caseTitle({ suspension, closing }: CreatorCase): string {
  if (closing) return `Closing: ${CLOSING_FOR[closing.reason]}`;
  if (suspension) return `Suspended: ${SUSPENDED_FOR[suspension.reason].label}`;
  return 'Something to fix';
}

export interface CaseWords {
  label: string;
  tone: StatusTone;
  /** Where it stands and what it asks of us, in a sentence or two. */
  says: string;
}

const NOT_REACHED = 'Our notice hasn’t reached them yet.';

/** A case for its card: what it waits for, and by when (27.5, 27.12, 30.10). */
export function caseWords(
  one: CreatorCase,
  step: CaseStep,
  { date, now, standing }: { date: Written; now: Date; standing: CreatorStanding },
): CaseWords {
  switch (step.step) {
    case 'fix':
      return {
        label: 'Time to fix it',
        tone: 'info',
        says: step.until
          ? `They have until ${date(step.until)} to fix it.`
          : `${NOT_REACHED} They get ${NOTICE_DAYS.fix} days from when it does.`,
      };
    case 'fix_over': {
      const until = one.warning && fixBy(one.warning.delivery, now);
      return {
        label: 'Their time is over',
        tone: 'warning',
        says: `They had until ${date(until ?? step.since)}. ${
          standing === 'suspended'
            ? 'The account is suspended for something else already: say whether they fixed this.'
            : 'If they didn’t fix it, you can suspend the account.'
        }`,
      };
    }
    case 'review': {
      const waits = one.suspension?.waits;
      const told = waits
        ? `We wait for ${WAITS_FOR[waits.for]}, and told them so on ${date(waits.toldAt)}. `
        : '';
      const limit = one.suspension && reviewLimit(one.suspension);
      const last = limit && limit <= now ? ` ${NOTICE_DAYS.reviewLimit} days are over.` : '';
      const money =
        standing === 'closed' ? ' The account is closed, so this decides about their money.' : '';
      return step.due < now
        ? {
            label: 'Overdue',
            tone: 'danger',
            says: `${told}We promised to finish the review, or to write to them, by ${date(step.due)}.${last}${money}`,
          }
        : {
            label: 'Under review',
            tone: 'warning',
            says: `${told}We finish the review by ${date(step.due)}, or tell them what we wait for.${last}${money}`,
          };
    }
    case 'too_young':
      return {
        label: 'Too young',
        tone: 'info',
        says: step.paid
          ? 'A parent or guardian agreed, so their payouts go on. It ends once they are old enough and agree to the terms again.'
          : 'Their payouts wait until a parent or guardian agrees in writing, or until they are old enough.',
      };
    case 'confirmed':
      return {
        label: 'Confirmed',
        tone: 'danger',
        says: `The review confirmed it on ${date(step.since)}. Their payouts go on, and the account stays suspended.`,
      };
    case 'closing':
      return {
        label: 'Closing',
        tone: 'warning',
        says: step.on
          ? `They know that the account closes on ${date(step.on)}. It doesn’t close by itself: on that day the queue asks us.`
          : `${NOT_REACHED} The ${NOTICE_DAYS.closing} days start when it does.`,
      };
    case 'closing_due':
      return {
        label: 'Can be closed',
        tone: 'danger',
        says: `The day that we gave them came on ${date(step.since)}. Close the account, or call it off.`,
      };
    case 'ended': {
      const { label, tone, says } = ENDED[step.outcome];
      return { label, tone, says: `${says} on ${date(step.at)}.` };
    }
  }
}

/** Whether a notice reached them (34.8), as the list of notices says it. */
export function deliveryWords(
  notice: Pick<AccountNotice, 'emailedAt' | 'undelivered' | 'shownAt' | 'readAt'>,
  date: Written,
): string {
  const { emailedAt, undelivered, shownAt, readAt } = notice;
  const email = undelivered
    ? 'The email didn’t reach them'
    : emailedAt
      ? `Emailed on ${date(emailedAt)}`
      : 'No email has gone yet';
  const dashboard = readAt
    ? `opened on their dashboard on ${date(readAt)}`
    : shownAt
      ? `shown on their dashboard on ${date(shownAt)}`
      : 'not seen on their dashboard yet';
  return `${email}; ${dashboard}.`;
}

const RELOAD = 'Reload the page to see where it stands.';

/** Why a change of an account was not made, with the status that the route answers with. */
export const ACCOUNT_PROBLEMS: Readonly<
  Record<AccountProblem, { status: 404 | 409; message: string }>
> = {
  not_found: { status: 404, message: 'No creator has this account.' },
  closed: { status: 409, message: `The account is closed. ${RELOAD}` },
  suspended_already: { status: 409, message: `The account is suspended already. ${RELOAD}` },
  changed: {
    status: 409,
    message: `Somebody has done something about this account since you opened the page. ${RELOAD}`,
  },
  too_early: { status: 409, message: 'The days that we gave them are not over yet.' },
  not_warned: {
    status: 409,
    message: `Ask them to fix it first. They get ${NOTICE_DAYS.fix} days, and only then can you suspend them for it.`,
  },
  too_late: {
    status: 409,
    message: `After ${NOTICE_DAYS.reviewLimit} days only the law, an authority or an open dispute can keep a review open. Finish it.`,
  },
  closing_already: { status: 409, message: `They know already that it closes. ${RELOAD}` },
  under_review: {
    status: 409,
    message: 'A review of this account is still open. Finish it first.',
  },
  address_taken: { status: 409, message: 'Another account has this address.' },
  held_already: { status: 409, message: `Their payouts are on hold for this already. ${RELOAD}` },
  no_details: {
    status: 409,
    message:
      'That account has money and no bank details, and nobody could give any once it’s closed. Ask them to sign in to it and add their bank details in Settings first.',
  },
  no_change: { status: 409, message: 'There is nothing to change.' },
};
