import { DISPUTE_HOLD } from '@sp/config';

import {
  CLOSED,
  LAST_PAYOUT,
  notice,
  noticeDay,
  objection,
  WITHHELD,
  type ClosingReason,
  type Notice,
  type SuspensionReason,
} from './notices';

/**
 * What we write as a case about somebody's account goes on (Creator Terms 27.12 to 27.14, 30.1,
 * 30.5, 30.7), and when a founder has changed for them how they sign in (4.8, 4.10). The rules of
 * `notices.ts` hold here too. A decision that they may dislike says how to object; something that
 * was done because they asked says what to do if they did not.
 */

const NOTHING_CHANGES = 'Nothing changes for your code, your sales or your payouts.';
const NOT_THEM = 'If you didn’t ask for this, reply to our email right away.';
/** For whoever has another hold on their payouts when this one ends. */
const STILL_HELD = 'Your payouts are still on hold for another reason, which we told you about.';
/** "We finished our review, and your payouts go on.", or that they still wait. */
const payoutsAfter = (what: string, held: boolean): string =>
  held ? `${what}. ${STILL_HELD}` : `${what}, and your payouts go on.`;

/** A warning is settled: they fixed it, or we take it back. */
export function warningSettledNotice(outcome: 'fixed' | 'dropped'): Notice<'review'> {
  if (outcome === 'fixed') {
    return notice('review', 'That problem is fixed', [
      `Thanks for fixing what we asked you to fix. ${NOTHING_CHANGES}`,
      'If it happens again, we may suspend your account without asking you first.',
    ]);
  }
  return notice('review', 'You don’t have to change anything', [
    'We asked you to fix something about how you promote our games. We looked at it again, and you don’t have to change anything. We’re sorry for the trouble.',
    NOTHING_CHANGES,
  ]);
}

export interface ReviewWaitNews {
  waitsFor: 'streamer' | 'bank' | 'card_processor' | 'authority';
  /** What we need from them, or what the others have to say, in a founder's own words. */
  details: string;
  /** The day the account was suspended. */
  since: Date;
  /** When we are done, or write to them again (27.12 (b)). */
  nextBy: Date;
  origin: string;
}

const WAITS_FOR: Readonly<Record<ReviewWaitNews['waitsFor'], string>> = {
  streamer: 'you',
  bank: 'a bank',
  card_processor: 'our card processor',
  authority: 'an authority',
};

/** A review takes longer than 30 days: whom we wait for, and until when (27.12 (b)). */
export function reviewWaitNotice(news: ReviewWaitNews): Notice<'review'> {
  return notice('review', 'Our review takes longer', [
    `We suspended your creator account on ${noticeDay(news.since)}, and our review isn’t finished yet. We’re waiting for ${WAITS_FOR[news.waitsFor]}.`,
    news.waitsFor === 'streamer' ? `What we need from you: ${news.details}` : news.details,
    `By ${noticeDay(news.nextBy)} we finish it or write to you again. Your payouts stay on hold until then.`,
    objection(news.origin),
  ]);
}

export interface ReviewEnd {
  reason: SuspensionReason;
  /** What the review found, in a founder's own words; null when we may not say (27.8). */
  facts: string | null;
  /** The account was closed meanwhile. */
  closed: boolean;
  /** Another hold still keeps their payouts back. */
  held: boolean;
  origin: string;
}

const CONFIRMED: Readonly<Record<Exclude<SuspensionReason, 'age'>, string>> = {
  not_fixed: 'The problem that we asked you to fix is still there.',
  fraud: 'It confirmed what we suspended it for.',
  law: 'The law, a court or an authority still requires the suspension.',
};

/** What becomes of an account that stays suspended (27.14, 30.10 (b) and (c)). */
const STAYS_SUSPENDED: Readonly<Record<Exclude<SuspensionReason, 'age'>, string>> = {
  not_fixed:
    'Once the problem is fixed, your code works again. If it isn’t, we may close your account, and we tell you at least 30 days before.',
  fraud: 'We may close your account because of this.',
  law: 'Once nobody requires it any more, your code works again. If that doesn’t happen, we may close your account.',
};

/**
 * A review is finished and confirmed the problem: their payouts go on, and we say what we keep back
 * (27.10, 27.13). For somebody who is too young a parent has agreed instead (3.7 (b)).
 */
export function reviewEndNotice(end: ReviewEnd): Notice<'review'> {
  if (end.reason === 'age') {
    return notice('review', 'Your parent or guardian agreed', [
      payoutsAfter('Your parent or guardian agreed in writing that we pay you', end.held),
      'We pay you what you’ve earned from real sales under the normal rules.',
      end.closed
        ? `Your account is closed. ${LAST_PAYOUT}`
        : 'Your account stays suspended until you’re old enough. When you are, write to us: we ask you to agree to our terms again, and your code works again.',
      objection(end.origin),
    ]);
  }
  return notice('review', 'Our review is finished', [
    `${payoutsAfter('We finished our review of your creator account', end.held)} ${CONFIRMED[end.reason]}`,
    end.facts ?? WITHHELD,
    'We pay you for your honest sales under the normal rules. We keep back only commission on sales that were refunded, lost in a dispute, your own purchases or part of a fraud.',
    end.closed
      ? `Your account is closed. ${LAST_PAYOUT}`
      : `Your account stays suspended, so your code isn’t accepted at checkout. ${STAYS_SUSPENDED[end.reason]}`,
    objection(end.origin),
  ]);
}

/** Why a suspension ends (27.14, 3.7 (c)). */
export type ReinstateReason = 'fixed' | 'nothing_wrong' | 'law_over' | 'old_enough';

const REINSTATED: Readonly<Record<ReinstateReason, string>> = {
  fixed: 'You fixed the problem.',
  nothing_wrong:
    'Our review found that you did nothing wrong. We’re sorry for the trouble this caused you.',
  law_over: 'The law, the court or the authority no longer asks for the suspension.',
  old_enough: 'You’re old enough now, and you agreed to our terms again.',
};

/** A suspension is over, for an account that works again or one that was closed meanwhile. */
export function reinstatedNotice(news: {
  why: ReinstateReason;
  closed: boolean;
  /** Another hold still keeps their payouts back. */
  held: boolean;
}): Notice<'review'> {
  const why = REINSTATED[news.why];
  return news.closed
    ? notice('review', 'Our review is finished', [
        `${payoutsAfter('We finished our review of your creator account', news.held)} ${why}`,
        `Your account is closed. ${LAST_PAYOUT}`,
      ])
    : notice('review', 'Your account works again', [
        `Your creator account isn’t suspended any more. ${why}`,
        payoutsAfter('Your code is accepted at checkout again', news.held),
      ]);
}

/** An announced closing that does not happen; a suspension stands. */
export function closingOffNotice(news: {
  suspended: boolean;
  /** They can still fix what it is suspended for. */
  toFix: boolean;
}): Notice<'review'> {
  return notice('review', 'Your account stays open', [
    'We told you that we’re closing your creator account. We aren’t any more.',
    news.suspended
      ? `It’s still suspended, so your code isn’t accepted at checkout.${
          news.toFix ? ' Once the problem is fixed, your code works again.' : ''
        }`
      : NOTHING_CHANGES,
  ]);
}

export interface Closed {
  reason: ClosingReason | 'asked';
  /** It was suspended, and still is if they come back. */
  suspended?: boolean;
  /** What it is based on, in a founder's own words, if there is more to say. */
  facts?: string;
  on: Date;
  origin: string;
}

/** An account that a founder has closed (30.1, 30.3, 30.5, 30.7, 30.10). */
export function closedNotice(closed: Closed): Notice<'closing'> {
  const { reason, suspended = false, facts, on, origin } = closed;
  const asked = reason === 'asked';
  return notice('closing', 'We closed your account', [
    asked
      ? `You asked us to close your creator account, and we closed it on ${noticeDay(on)}.`
      : `We closed your creator account on ${noticeDay(on)}. ${CLOSED[reason]}`,
    facts,
    'New orders earn no commission any more, your page is offline, and your badge, overlay and chat commands have stopped. Your code stays reserved.',
    `${reason === 'serious_case' ? 'Money from honest sales is still yours.' : 'Your sales from before still clear and get paid.'} ${LAST_PAYOUT} If you haven’t saved your payout details, write to us.`,
    asked
      ? `You can come back: sign in with the same Twitch or Google account, and agree to our terms again.${
          suspended ? ' Your account is still suspended then.' : ''
        }`
      : 'If you want to come back, write to us.',
    asked ? NOT_THEM : objection(origin),
  ]);
}

export interface SignInChange {
  /** The account has another address now. */
  address: boolean;
  /** The Twitch and Google accounts that opened it do so no longer. */
  forgotten: boolean;
}

/** A founder changed how somebody signs in, because they asked (4.8). The new address is not named. */
export function signInNotice({ address, forgotten }: SignInChange): Notice<'sign_in'> {
  return notice('sign_in', 'How you sign in has changed', [
    `You asked us to help you get back into your creator account. ${
      address
        ? 'It now has the email address you gave us: sign in with a Twitch or Google account that uses that address.'
        : 'Sign in with another Twitch or Google account that uses the email address on your account.'
    }`,
    forgotten
      ? 'The Twitch or Google account you signed in with before doesn’t open it any more.'
      : null,
    'We signed you out everywhere.',
    NOT_THEM,
  ]);
}

const PLATFORM = { twitch: 'Twitch', google: 'Google' } as const;

export interface AddedSignIn {
  provider: keyof typeof PLATFORM;
  /** It had another streamer's account with us, which its owner closed and can have back (30.7). */
  hadAnother: boolean;
  /** Those that open the account besides it. The streamer may not know one of them either. */
  others: readonly (keyof typeof PLATFORM)[];
}

/** "a Twitch account and 2 Google accounts". */
const accountsAt = (providers: AddedSignIn['others']): string =>
  (['twitch', 'google'] as const)
    .map((provider) => [PLATFORM[provider], providers.filter((one) => one === provider).length])
    .flatMap(([name, count]) =>
      count === 0 ? [] : [count === 1 ? `a ${name} account` : `${count} ${name} accounts`],
    )
    .join(' and ');

/**
 * Another Twitch or Google account signed in to somebody's account by its address (13). It stands on
 * their dashboard as well, since whoever did it may be reading their emails.
 */
export function addedSignInNotice({
  provider,
  hadAnother,
  others,
}: AddedSignIn): Notice<'sign_in'> {
  const name = PLATFORM[provider];
  return notice('sign_in', `A ${name} account signed in to yours`, [
    `A ${name} account signed in to your StreamerPay account, because it has the same email address.${
      hadAnother ? '' : ' It can sign in from now on.'
    }`,
    hadAnother
      ? `It had another StreamerPay account, which was closed. If that one was yours and you want it back, with its code and its balance, close this one in Settings and sign in with ${name} again.`
      : null,
    others.length > 0 ? `Your account also opens with ${accountsAt(others)}.` : null,
    `${
      others.length > 0
        ? `If ${others.length === 1 ? 'both are' : 'all of these are'} yours, there’s nothing to do. If one isn’t, reply to our email right away.`
        : 'If that was you, there’s nothing to do. If it wasn’t, reply to our email right away.'
    } Somebody may be able to read your emails, so change the password of your mailbox too.`,
  ]);
}

/** Two accounts became one, because their owner told us (4.10): what each of them hears. */
export function secondAccountNotices(pages: { stays: string; closes: string }): {
  stays: Notice<'sign_in'>;
  closes: Notice<'closing'>;
} {
  const lastPayout =
    'What both accounts have earned stays yours, except a launch boost or a referral share that only the second account made possible. We send what’s left on the closed one in one last payout, with no minimum, after its last sale has cleared. Money that’s on hold then follows once its hold has ended.';
  return {
    stays: notice('sign_in', 'You have one account now', [
      `You told us that you have two creator accounts. We closed the one with the page @${pages.closes}, and you go on with this one, @${pages.stays}.`,
      'The Twitch and Google accounts you signed in with open this one from now on.',
      lastPayout,
      NOT_THEM,
    ]),
    closes: notice('closing', 'We closed your second account', [
      `You told us that you have two creator accounts. We closed this one, @${pages.closes}, and you go on with @${pages.stays}. The Twitch or Google account you signed in with here opens that one from now on.`,
      'New orders with the closed account’s code earn no commission any more, and its page is offline. The code stays reserved.',
      lastPayout,
      NOT_THEM,
    ]),
  };
}

/**
 * The hold on payouts for disputes is over (27.2, 27.4): the share of disputed sales is back where it may
 * be, or our review found nothing wrong.
 */
export function disputeHoldEndedNotice(end: {
  by: 'rate' | 'review';
  /** Another hold still keeps their payouts back. */
  still: boolean;
}): Notice<'review'> {
  const why =
    end.by === 'rate'
      ? `Your dispute rate is back at ${DISPUTE_HOLD.percent}% or below`
      : 'We looked at the sales that were disputed, and we found nothing wrong on your side';
  return notice('review', end.still ? 'One hold on your payouts is over' : 'Your payouts go on', [
    end.still ? `${why}. ${STILL_HELD}` : `${why}, so your payouts are no longer on hold.`,
    end.still ? null : 'What has cleared goes out with your next payout.',
  ]);
}

/** What a founder had confirmed was wrong (28.4): nothing stands between them and the full tier. */
export function flagsClearedNotice(): Notice<'review'> {
  return notice('review', 'We were wrong about your account', [
    'We told you that we saw signs that our Creator Terms were broken. We looked again, and we were wrong. We’re sorry for the trouble.',
    'Nothing keeps you from the full tier any more. If your channel makes it, you get it by itself, within a day.',
  ]);
}

/** A founder confirmed a sign of fraud (5.2, 27.1): they lose the full tier, and nothing else. */
export function limitedTierNotice({ origin }: { origin: string }): Notice<'review'> {
  return notice('review', 'Your account moves to the limited tier', [
    'We saw signs that our Creator Terms were broken, and after a closer look we’re sure of it. So your account moves to the limited tier.',
    'There you get no playtest builds, and you’re not shown under “Live now” on our game pages. Your code, your commission and your payouts stay as they are.',
    objection(origin),
  ]);
}
