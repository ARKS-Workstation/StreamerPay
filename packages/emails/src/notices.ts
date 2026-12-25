import { DISPUTE_HOLD, NOTICE_DAYS } from '@sp/config';
import { DEFAULT_LOCALE, DEFAULT_TIME_ZONE } from '@sp/ui/format';

/**
 * What we write when we tell a creator about our terms or a decision about their account (Creator
 * Terms 26.1 (d), sections 27 to 30). Each text says what the clause behind it promises to say, is
 * emailed and stands on their dashboard word for word, and is kept as it was sent. What a founder
 * adds in their own words is passed in as it is.
 *
 * A notice holds no buyer's name, address, country or price (CLAUDE.md): those who write a
 * founder's part are told so where they write it.
 */

/** A notice, as `tellCreator` in @sp/db takes it. */
export interface Notice<Kind extends string> {
  kind: Kind;
  subject: string;
  /** Plain text; an empty line starts a paragraph. */
  body: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const dayFormat = new Intl.DateTimeFormat(DEFAULT_LOCALE, {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: DEFAULT_TIME_ZONE,
});

/** A day in a notice, always with its year: a notice is kept for years. */
export const noticeDay = (date: Date): string => dayFormat.format(date);

/** Clauses 28.1 to 28.3: every decision says how to object. */
export const objection = (origin: string) =>
  `If you disagree, tell us: reply to our email, or write to us at ${origin}/contact. A person looks at it, it costs nothing, and you get an answer within ${NOTICE_DAYS.objection} days.`;

/** Clause 27.12 (a) and (b). */
const REVIEW = `We finish our review within ${NOTICE_DAYS.review} days, or tell you what we’re still waiting for.`;

export const notice = <Kind extends string>(
  kind: Kind,
  subject: string,
  paragraphs: readonly (string | null | undefined)[],
): Notice<Kind> => ({
  kind,
  subject,
  body: paragraphs
    .map((paragraph) => paragraph?.trim())
    .filter(Boolean)
    .join('\n\n'),
});

export interface TermsChange {
  /** The day the new version starts to apply. */
  startsOn: Date;
  /** What is new, and why, in a founder's own words (29.2). */
  whatIsNew: string;
  why: string;
  /** Why it starts sooner than after the usual notice (29.3); null when it does not. */
  sooner: 'better_for_you' | 'law' | null;
  origin: string;
}

const SOONER = {
  better_for_you: 'It starts this soon because it only makes things better for you.',
  law: 'It starts this soon because the law requires it.',
} as const;

/** New Creator Terms (29.2, 29.3, 29.7, 29.9). */
export function termsNotice(change: TermsChange): Notice<'terms'> {
  const day = noticeDay(change.startsOn);
  return notice('terms', `Our Creator Terms change on ${day}`, [
    `Our Creator Terms change on ${day}. Until then, the version you agreed to still applies.${
      change.sooner ? ` ${SOONER[change.sooner]}` : ''
    }`,
    `What’s new: ${change.whatIsNew}`,
    `Why: ${change.why}`,
    `You can read the new version at ${change.origin}/terms/creator. When you next sign in, we ask you to accept it. If you don’t, your code keeps working, and the new version applies to orders that start checkout after ${day}.`,
    `What you’ve earned by then stays as it is. If you don’t want the new version, you can close your account before ${day}.`,
  ]);
}

/** Why money waits (27.2), for every hold that we email about: one on payouts, or that needs them. */
export type HoldReason =
  'disputes' | 'terms_check' | 'bank_change' | 'sanctions_match' | 'tax_information' | 'referral';

export interface Hold {
  reason: HoldReason;
  /** The day the hold started. */
  since: Date;
  /** What we need from them, in a founder's own words. */
  ask?: string;
  origin: string;
}

interface HoldWords {
  /** What waits; "Your payouts" when left out. */
  held?: readonly [what: string, is: string, has: string];
  why: string;
  ends: (since: Date) => string;
  /** It ends with a review, which has its own time (27.12). */
  reviewed?: boolean;
}

const HOLDS: Readonly<Record<HoldReason, HoldWords>> = {
  disputes: {
    why: `More than ${DISPUTE_HOLD.percent}% of your sales in the last ${DISPUTE_HOLD.days} days were disputed, and at least ${DISPUTE_HOLD.atLeast} of them.`,
    ends: () =>
      `The hold ends when that rate is back at ${DISPUTE_HOLD.percent}% or below, or when our review finds nothing wrong, whichever comes first.`,
    reviewed: true,
  },
  terms_check: {
    why: 'We saw signs that our Creator Terms were broken, and we’re looking into it.',
    ends: () => 'The hold ends when our review is finished.',
    reviewed: true,
  },
  bank_change: {
    held: ['Your next payout', 'is', 'has'],
    why: 'Your bank details changed, and the wait protects you if that wasn’t you.',
    ends: (since) =>
      `The hold ends by itself after ${NOTICE_DAYS.bankChange} days, on ${noticeDay(new Date(since.getTime() + NOTICE_DAYS.bankChange * DAY_MS))}. If you didn’t change them, reply to our email right away.`,
  },
  sanctions_match: {
    why: 'Your name matches a name on a sanctions list, which also happens to people who only share one.',
    ends: () => 'The hold ends when the match is cleared up.',
    reviewed: true,
  },
  tax_information: {
    why: 'We need tax information from you before we may pay you.',
    ends: () => 'The hold ends when we have it.',
  },
  referral: {
    held: ['Your referral shares', 'are', 'have'],
    why: 'We’re checking that you and a streamer you invited, or who invited you, are two different people.',
    ends: () =>
      'The hold ends when the check is passed, or when a person has decided. Your own commission isn’t part of it.',
    reviewed: true,
  },
};

/** A hold on payouts, or one that needs something from them (27.2 to 27.4). */
export function holdNotice(hold: Hold): Notice<'hold'> {
  const { held = ['Your payouts', 'are', 'have'], why, ends, reviewed } = HOLDS[hold.reason];
  const [what, is, has] = held;
  return notice('hold', `${what} ${is} on hold`, [
    `${what} ${has} been on hold since ${noticeDay(hold.since)}. ${why}`,
    hold.ask ? `What we need from you: ${hold.ask}` : null,
    `${ends(hold.since)}${reviewed ? ` ${REVIEW}` : ''}`,
    'A hold is not a penalty. When it ends without a problem, the money goes out with your next payout. Your code keeps working, and new sales count as usual.',
    objection(hold.origin),
  ]);
}

export interface Warning {
  /** What is wrong and how to fix it, in a founder's own words. */
  problem: string;
  /** The day it was written; they have 14 days from the day it reaches them (27.5, 34.8). */
  now: Date;
  origin: string;
}

/** A problem to fix before we may suspend the account (27.5, 27.6 (a)). */
export function warningNotice(warning: Warning): Notice<'warning'> {
  const day = noticeDay(new Date(warning.now.getTime() + NOTICE_DAYS.fix * DAY_MS));
  return notice('warning', `Please fix this by ${day}`, [
    'Something about how you promote our games doesn’t follow our Creator Terms:',
    warning.problem,
    `You have ${NOTICE_DAYS.fix} days to fix it, until ${day}. Reply to our email when it’s done.`,
    'Until then nothing changes for your code, your sales or your payouts. If it isn’t fixed by that day, we may suspend your account.',
    objection(warning.origin),
  ]);
}

/** Why an account is suspended (27.6). */
export type SuspensionReason = 'not_fixed' | 'fraud' | 'law' | 'age';

const SUSPENDED: Readonly<Record<SuspensionReason, string>> = {
  not_fixed: 'A problem that we asked you to fix is still there, or came back.',
  fraud:
    'We have good reason to believe that you took part in something our Creator Terms call serious, such as fraud, false sales, bots, spam, impersonation, or promotion next to hateful or violent content.',
  law: 'The law, a court or an authority requires it.',
  age: 'You’re younger than our Creator Terms allow.',
};

/** Clause 27.8: what stays unsaid is said to be. */
export const WITHHELD =
  'There are details we can’t tell you, because the law forbids it or because they would help somebody get around our checks.';

export interface Suspension {
  reason: SuspensionReason;
  /** What it is based on, in a founder's own words; null when we may not say (27.8). */
  facts: string | null;
  /** The day it started. */
  since: Date;
  origin: string;
}

/** How it goes on: with a review, but for somebody who is too young (3.7, 27.12 (d)). */
const goesOn = (reason: SuspensionReason): string =>
  reason === 'age'
    ? 'What you’ve earned from real sales stays yours. We pay it once a parent or guardian agrees in writing, or once you’re old enough. When you are, write to us: we ask you to agree to our terms again, and your code works again.'
    : `${reason === 'not_fixed' ? 'Once the problem is fixed, your code works again. ' : ''}${REVIEW} Then we pay you for your honest sales, whether you come back or not.`;

/** A suspension: the reasons, the facts, what is held and how to object (27.8 to 27.10). */
export function suspensionNotice(suspension: Suspension): Notice<'suspension'> {
  return notice('suspension', 'Your account is suspended', [
    `We suspended your creator account on ${noticeDay(suspension.since)}. ${SUSPENDED[suspension.reason]}`,
    suspension.facts ?? WITHHELD,
    'While it is suspended, your code isn’t accepted at checkout and your payouts are on hold. Your links still open our game pages, and your sales from before still clear or reverse as usual. You can still sign in to see your money and your data.',
    goesOn(suspension.reason),
    objection(suspension.origin),
  ]);
}

/** Why we close an account (30.10): the last at once, the others 30 days after we said so. */
export type AnnouncedClosing = 'program_ends' | 'law' | 'bank' | 'card_processor' | 'not_fixed';
export type ClosingReason = AnnouncedClosing | 'serious_case';

export const CLOSED: Readonly<Record<ClosingReason, string>> = {
  program_ends: 'We’re ending the whole program.',
  law: 'A law no longer lets us keep it open.',
  bank: 'Our bank no longer lets us keep it open.',
  card_processor: 'Our card processor no longer lets us keep it open.',
  not_fixed: 'It is suspended, and the problem behind that isn’t fixed.',
  serious_case: 'Our review confirmed the serious case that it was suspended for.',
};

/** The end of a closed account's money (30.5). */
export const LAST_PAYOUT =
  'We send what’s left in one last payout, with no minimum, after your last sale has cleared and every hold has ended.';

export interface Closing {
  reason: AnnouncedClosing;
  /** What it is based on, in a founder's own words, if there is more to say. */
  facts?: string;
  /** The day it closes: at least 30 days ahead. */
  closesOn: Date;
  origin: string;
}

/** An account that we will close (30.3, 30.5, 30.10). */
export function closingNotice(closing: Closing): Notice<'closing'> {
  const day = noticeDay(closing.closesOn);
  return notice('closing', `Your account closes on ${day}`, [
    `We’re closing your creator account on ${day}. ${CLOSED[closing.reason]}`,
    closing.facts,
    closing.reason === 'not_fixed'
      ? 'If you fix it before that day, your account stays open.'
      : null,
    'From that day, new orders earn no commission, your page goes offline, and your badge, overlay and chat commands stop. Your code stays reserved.',
    `Your sales from before still clear and get paid. ${LAST_PAYOUT}`,
    'Save your payout details and download your data before that day.',
    objection(closing.origin),
  ]);
}
