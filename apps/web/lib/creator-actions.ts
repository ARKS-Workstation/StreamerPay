import { NOTICE_DAYS, terms } from '@sp/config';
import type { AccountState, CreatorCase, CreatorProfile } from '@sp/db';
import {
  ANNOUNCED_CLOSINGS,
  caseStep,
  EMAIL_PAUSE_DAYS,
  mayWaitLonger,
  REINSTATED_FOR,
  REVIEW_WAITS,
  reviewLimit,
  type AnnouncedClosing,
  type SuspensionReason,
} from '@sp/domain';
import { formatShare, WITHHELD, type OnePerson } from '@sp/emails';

import {
  CLOSING_FOR,
  REINSTATED,
  SHOWS_ONE_PERSON,
  SUSPENDED_FOR,
  WAITS_FOR,
} from '../chrome/creator-copy';
import { WORDS_MISSING, WORDS_SLOT, type NoticeView } from '../chrome/notice-words';
import type { CreatorChange } from './creator-changes';
import { accountNotices } from './creator-notices';

/**
 * What a founder can do about a creator's account at this moment (plan 12.1, 14.2; Creator Terms
 * 3.7, 6.7, 27, 30 and 36), for the page to show: a button, the dialog behind it, and what the
 * creator will read. `@sp/db` decides whether it may happen; this only leaves out what it would
 * refuse.
 */

export interface ActionOption {
  value: string;
  label: string;
  /** What it means, shown once it is picked. */
  says: string;
  /** What they read if it is this one. */
  notice: NoticeView;
}

export interface ActionView {
  /** The last part of the route's address. */
  change: CreatorChange;
  /** What goes along as it is. */
  body: Readonly<Record<string, string | boolean | null>>;
  /** On the button that opens it, and on the one that does it. */
  label: string;
  title: string;
  /** What happens, and when not to. */
  says: string;
  /** Said once it is done. */
  done: string;
  destructive: boolean;
  /** Something to pick first; `field` is what the answer is sent as. */
  choice: { field: string; label: string; options: readonly ActionOption[] } | null;
  /** What the founder writes. */
  words: {
    field: string;
    label: string;
    help: string;
    optional: boolean;
    /** What they read instead when we keep the details back; null when we never do. */
    withheld: string | null;
  } | null;
  /** What to say where it asks why, for the log; null when it does not ask. */
  reason: string | null;
  /** What they read, unless that depends on the choice; null when they hear nothing of it. */
  notice: NoticeView | null;
}

const THEY_READ =
  'They read this as you write it. Never name a buyer, or say where one lives or what they paid.';
const LOGGED = 'It goes in the audit log for good, so leave out names and addresses.';

const action = (
  view: Pick<ActionView, 'change' | 'label' | 'title' | 'says' | 'done'> & Partial<ActionView>,
): ActionView => ({
  body: {},
  destructive: false,
  choice: null,
  words: null,
  reason: null,
  notice: null,
  ...view,
});

const more = {
  field: 'facts',
  label: 'More about it (optional)',
  help: THEY_READ,
  optional: true,
  withheld: null,
};

type Profile = Pick<
  CreatorProfile,
  'handle' | 'standing' | 'holds' | 'foundFraud' | 'closure' | 'pausedUntil' | 'channels'
>;

export interface AccountActions {
  /** What can be done about the account as a whole. */
  account: ActionView[];
  /** What each of its open cases waits for, by the case's ID. */
  cases: Readonly<Record<string, ActionView[]>>;
  emails: ActionView[];
  /** Of their channels on YouTube: those on Twitch they disconnect there themselves. */
  watching: ActionView[];
  signIn: ActionView[];
}

/** Everything a founder can do about this account now. */
export function accountActions(
  profile: Profile,
  cases: readonly CreatorCase[],
  { now, origin }: { now: Date; origin: string },
): AccountActions {
  const { handle, standing, holds, foundFraud, closure, pausedUntil, channels } = profile;
  const page = `@${handle}`;
  const notices = accountNotices({ origin, now });
  const closed = standing === 'closed';
  const state: AccountState = {
    suspended: standing === 'suspended',
    closed,
    held: holds.some(({ reason }) => reason !== 'suspension'),
  };
  const open = cases.filter(({ ended }) => ended === null);
  const closes = open.some(({ closing }) => closing !== null);

  const suspend = (reasons: readonly SuspensionReason[], caseId: string | null) =>
    action({
      change: 'suspend',
      body: reasons.length === 1 ? { caseId, why: reasons[0] ?? null } : { caseId },
      label: 'Suspend the account',
      title: `Suspend ${page}`,
      says: `${
        caseId ? 'Only if they didn’t fix it. ' : ''
      }Their code stops working at checkout and their payouts go on hold, right now.`,
      done: 'The account is suspended.',
      destructive: true,
      choice:
        reasons.length === 1
          ? null
          : {
              field: 'why',
              label: 'Why',
              options: reasons.map((why) => ({
                value: why,
                ...SUSPENDED_FOR[why],
                notice: notices.suspended(why, WORDS_SLOT),
              })),
            },
      words: {
        field: 'facts',
        label: 'What it is based on',
        help: THEY_READ,
        optional: false,
        withheld: WITHHELD,
      },
      notice: reasons.length === 1 ? notices.suspended('not_fixed', WORDS_SLOT) : null,
    });

  const reinstate = (caseId: string | null, reason: SuspensionReason) =>
    action({
      change: 'reinstate',
      body: { caseId },
      label: 'End the suspension',
      title: `End the suspension of ${page}`,
      says: closed
        ? 'The case ends. The account stays closed, and they find it open if they come back.'
        : 'Their code works at checkout again.',
      done: closed ? 'The case is over.' : 'The suspension is over.',
      choice: {
        field: 'why',
        label: 'Why',
        options: REINSTATED_FOR[reason].map((why) => ({
          value: why,
          ...REINSTATED[why],
          notice: notices.reinstated(why, { ...state, suspended: false }),
        })),
      },
    });

  const announce = (reasons: readonly AnnouncedClosing[], caseId: string | null) =>
    action({
      change: 'announce-closing',
      body: caseId ? { caseId, why: 'not_fixed' } : { caseId },
      label: 'Announce that it closes',
      title: `Announce that the account of ${page} closes`,
      says: `They get ${NOTICE_DAYS.closing} days from when our email reaches them. Nothing closes by itself: when the day comes, the queue asks you.${
        caseId ? ' This also ends the review, so the suspension no longer holds their payouts.' : ''
      }`,
      done: 'They hear that the account closes.',
      destructive: true,
      choice: caseId
        ? null
        : {
            field: 'why',
            label: 'Why',
            options: reasons.map((why) => ({
              value: why,
              label: CLOSING_FOR[why],
              says: '',
              notice: notices.closes(why, WORDS_SLOT),
            })),
          },
      words: more,
      notice: caseId ? notices.closes('not_fixed', WORDS_SLOT) : null,
    });

  const close = (caseId: string, says: string, notice: NoticeView) =>
    action({
      change: 'close',
      body: { caseId },
      label: 'Close the account',
      title: `Close the account of ${page}`,
      says: `${says} Their page goes offline and new orders earn them nothing. What they have earned from honest sales is still paid out.`,
      done: 'The account is closed.',
      destructive: true,
      words: more,
      notice,
    });

  const ofCase = (one: CreatorCase): ActionView[] => {
    const { id, suspension, closing } = one;
    const step = caseStep(one, now);
    const body = { caseId: id };
    const lift = suspension ? [reinstate(id, suspension.reason)] : [];
    const callOff = closing
      ? [
          action({
            change: 'call-off-closing',
            body,
            label: 'Call it off',
            title: `Keep the account of ${page} open`,
            says: suspension
              ? 'The account doesn’t close. The suspension stands.'
              : 'The account doesn’t close.',
            done: 'The account stays open.',
            notice: notices.staysOpen(closing.reason, state),
          }),
        ]
      : [];
    switch (step.step) {
      case 'fix':
      case 'fix_over':
        return [
          action({
            change: 'settle-warning',
            body: { ...body, outcome: 'fixed' },
            label: 'Mark as fixed',
            title: 'Did they fix it?',
            says: 'The case ends. If they do it again, you can suspend them without asking first.',
            done: 'It is settled: they fixed it.',
            notice: notices.settled('fixed'),
          }),
          action({
            change: 'settle-warning',
            body: { ...body, outcome: 'dropped' },
            label: 'Take it back',
            title: 'Take this back?',
            says: 'The case ends, and they don’t have to change anything.',
            done: 'It is taken back.',
            notice: notices.settled('dropped'),
          }),
          ...(step.step === 'fix_over' && !state.suspended ? [suspend(['not_fixed'], id)] : []),
        ];
      case 'review': {
        if (!suspension) return [];
        // After 180 days only a law, an authority or an open dispute keeps a review open (27.12 (c)).
        const over = reviewLimit(suspension) <= now;
        return [
          action({
            change: 'extend-review',
            body,
            label: 'Say what we wait for',
            title: 'Tell them what the review waits for',
            says: over
              ? `${NOTICE_DAYS.reviewLimit} days are over, so only the law, an authority or an open dispute can keep it open. This gives us ${NOTICE_DAYS.review} more days.`
              : `This gives us ${NOTICE_DAYS.review} more days from today.`,
            done: 'They hear what we wait for.',
            choice: {
              field: 'waitsFor',
              label: 'We wait for',
              options: REVIEW_WAITS.filter((wait) => !over || mayWaitLonger(wait)).map((wait) => ({
                value: wait,
                label: WAITS_FOR[wait],
                says: wait === 'streamer' ? 'Write what we need from them.' : '',
                notice: notices.waits(suspension, wait, WORDS_SLOT),
              })),
            },
            words: {
              field: 'details',
              label: 'What for',
              help: THEY_READ,
              optional: false,
              withheld: null,
            },
          }),
          action({
            change: 'finish-review',
            body,
            label: 'Finish the review',
            title: 'Finish the review: the problem is confirmed',
            says: closed
              ? 'The case ends, and the suspension no longer holds their last payout. Take back the sales that were part of a fraud first, on the page of their sales.'
              : 'The account stays suspended, and the suspension no longer holds their payouts. Take back the sales that were part of a fraud first, on the page of their sales.',
            done: 'The review is finished.',
            words: {
              field: 'finding',
              label: 'What the review found',
              help: THEY_READ,
              optional: false,
              withheld: WITHHELD,
            },
            notice: notices.reviewed(suspension.reason, WORDS_SLOT, state),
          }),
          ...lift,
          ...(suspension.reason === 'not_fixed' && !closed && !closes
            ? [announce(['not_fixed'], id)]
            : []),
        ];
      }
      case 'too_young':
        return [
          ...(step.paid
            ? []
            : [
                action({
                  change: 'finish-review',
                  body: { ...body, withheld: true },
                  label: 'A parent agreed',
                  title: 'Did a parent or guardian agree?',
                  says: `Only once we have it in writing that we pay them (Creator Terms 3.7). ${
                    closed
                      ? 'The case ends, and their last payout no longer waits for it.'
                      : 'The account stays suspended until they are old enough.'
                  }`,
                  // Who agreed stays with us: no notice says it.
                  done: 'Their payouts no longer wait for that.',
                  words: {
                    field: 'finding',
                    label: 'What we have in writing',
                    help: 'Who agreed, when, and where we keep it. Only founders read this.',
                    optional: false,
                    withheld: null,
                  },
                  notice: notices.reviewed('age', null, state),
                }),
              ]),
          ...lift,
        ];
      case 'confirmed':
        return [
          ...lift,
          ...(suspension?.reason === 'not_fixed'
            ? closes
              ? []
              : [announce(['not_fixed'], id)]
            : [
                close(
                  id,
                  'The review has confirmed a serious case, so it closes right away.',
                  notices.closed({ cause: 'serious_case', suspended: state.suspended }, WORDS_SLOT),
                ),
              ]),
        ];
      case 'closing':
        return [...callOff, ...lift];
      case 'closing_due':
        return [
          ...(closing
            ? [
                close(
                  id,
                  'The day that we announced has come.',
                  notices.closed({ cause: closing.reason, suspended: state.suspended }, WORDS_SLOT),
                ),
              ]
            : []),
          ...callOff,
          ...lift,
        ];
      case 'ended':
        return [];
    }
  };

  /** They did it again after a warning that they had settled: no second one (27.6 (a)). */
  const again = cases.some(
    ({ warning, ended }) => warning && (ended?.outcome === 'fixed' || ended?.outcome === 'lifted'),
  );
  const ofAccount = (): ActionView[] => {
    if (closed) {
      const ours = closure && closure.cause !== 'asked' && closure.cause !== 'unfinished';
      return ours && !closure.mayReturn && open.length === 0
        ? [
            action({
              change: 'let-return',
              label: 'Let them come back',
              title: `Let the owner of ${page} come back`,
              says: 'They sign in with the Twitch or Google account they had, and agree to the terms again. We don’t write to them, so answer them where they wrote to you.',
              done: 'They can come back.',
              reason: `Why, and how you know that it is them. ${LOGGED}`,
            }),
          ]
        : [];
    }
    const withoutCase = state.suspended && !open.some(({ suspension }) => suspension !== null);
    return [
      ...(state.suspended
        ? []
        : [
            action({
              change: 'warn',
              label: 'Ask them to fix something',
              title: `Ask ${page} to fix something`,
              says: `They get ${NOTICE_DAYS.fix} days from when our email reaches them. Until then nothing changes for them.`,
              done: 'They hear what to fix.',
              words: {
                field: 'problem',
                label: 'What is wrong, and how to fix it',
                help: THEY_READ,
                optional: false,
                withheld: null,
              },
              notice: notices.warned(WORDS_SLOT),
            }),
            suspend([...(again ? (['not_fixed'] as const) : []), 'fraud', 'law', 'age'], null),
          ]),
      ...(withoutCase ? [reinstate(null, 'not_fixed')] : []),
      ...(foundFraud
        ? [
            action({
              change: 'clear-flags',
              label: 'Take the fraud finding back',
              title: `Were we wrong about ${page}?`,
              says: 'A founder confirmed a sign of fraud, and that keeps them on the limited tier. Taking it back opens the way to the full tier, and whatever is still on hold for it is released. Sales that were taken back stay so: credit them on the page of their sales.',
              done: 'They can get the full tier again.',
              reason: `What showed that we were wrong. ${LOGGED}`,
              notice: notices.flagsCleared,
            }),
          ]
        : []),
      ...(closes
        ? []
        : [
            announce(
              ANNOUNCED_CLOSINGS.filter((why) => why !== 'not_fixed'),
              null,
            ),
          ]),
      ...(holds.some(({ reason }) => reason === 'details_check')
        ? []
        : [
            action({
              change: 'hold-payouts',
              label: 'Hold their payouts',
              title: `Hold the payouts of ${page}`,
              says: 'For when they tell us that a change of their bank details wasn’t theirs, or you can’t tell whose account it is (Creator Terms 16.10). It lasts until you end it in the queue, where you also read what to do. They get a notice about it.',
              done: 'Their payouts are on hold.',
              destructive: true,
              reason: `What you know of it. ${LOGGED}`,
            }),
          ]),
      action({
        change: 'close-as-asked',
        label: 'Close it because they asked',
        title: `Close the account of ${page} for them`,
        says: 'Only if they wrote to us and asked: they can also close it in Settings. Their page goes offline, new orders earn them nothing, and what they have earned is paid out.',
        done: 'The account is closed.',
        destructive: true,
        reason: `How they asked, and how you know that it was them. ${LOGGED}`,
        notice: notices.closed({ cause: 'asked', suspended: state.suspended }, null),
      }),
    ];
  };

  return {
    account: ofAccount(),
    cases: Object.fromEntries(open.map((one) => [one.id, ofCase(one)])),
    emails: closed
      ? []
      : [
          pausedUntil
            ? action({
                change: 'resume-emails',
                label: 'Start emails again',
                title: `Start our emails to ${page} again`,
                says: 'Tips, recaps and playtest invitations go to them again.',
                done: 'Our emails go to them again.',
                reason: `How they asked. ${LOGGED}`,
              })
            : action({
                change: 'pause-emails',
                label: `Pause emails for ${EMAIL_PAUSE_DAYS} days`,
                title: `Pause our emails to ${page}`,
                says: 'No tips, recaps or playtest invitations until then. Receipts, payout notices and notices about their account still go to them.',
                done: 'Our emails to them are paused.',
                reason: `How they asked. ${LOGGED}`,
              }),
        ],
    watching: closed
      ? []
      : channels
          .filter(({ platform }) => platform === 'youtube')
          .map(({ platformChannelId, displayName }) =>
            action({
              change: 'stop-watching',
              body: { channelId: platformChannelId },
              label: `Stop watching ${displayName ?? platformChannelId} on YouTube`,
              title: `Stop watching a YouTube channel of ${page}`,
              says: 'For somebody who wrote to us and asked. We forget the channel, and what we know of its videos. Their code, their page and their payouts go on, and they can prove the channel again.',
              done: 'We don’t watch this channel any more.',
              destructive: true,
              reason: `How they asked, and how you know that it was them. ${LOGGED}`,
            }),
          ),
    signIn: closed
      ? []
      : [
          action({
            change: 'sign-out',
            label: 'Sign out everywhere',
            title: `Sign ${page} out everywhere`,
            says: 'On every device they have to sign in again. Their code, their page and their payouts go on.',
            done: 'They are signed out on every device.',
            reason: `Why. ${LOGGED}`,
          }),
        ],
  };
}

/** What they read when a founder changes how they sign in, by what changes (4.8). */
export interface SignInNotices {
  address: NoticeView;
  accounts: NoticeView;
  both: NoticeView;
}

/** When a notice goes out, and the address of our site in it. */
type Reading = Parameters<typeof accountNotices>[0];

export function signInNotices(reading: Reading): SignInNotices {
  const { signIn } = accountNotices(reading);
  return {
    address: signIn({ address: true, forgotten: false }),
    accounts: signIn({ address: false, forgotten: true }),
    both: signIn({ address: true, forgotten: true }),
  };
}

/** A change that names another creator, by the page that a founder types. It always asks why. */
export interface PageActionView extends Pick<
  ActionView,
  'change' | 'body' | 'label' | 'title' | 'says' | 'done'
> {
  /** Asks for the page. */
  asks: string;
  /** Refusals that are about that page, by their codes. */
  about: readonly string[];
  /** The change in a sentence, with a slot for the page. */
  restates: string;
  reason: string;
  /** What each of them reads, with a slot for the page where it is named. */
  notices: readonly { title: string; notice: NoticeView }[];
}

/** One person with two accounts goes on with this one (4.10). */
export function closeSecond({ handle }: Pick<Profile, 'handle'>, reading: Reading): PageActionView {
  const { stays, closes } = accountNotices(reading).oneAccount({
    stays: handle,
    closes: WORDS_SLOT,
  });
  return {
    change: 'close-second',
    body: {},
    label: 'Close their second account',
    title: 'Close their second account',
    says: 'Only for one person who told us about both (Creator Terms 4.10). They go on with this account, and sign in to it with the Twitch and Google accounts of both. What each has earned stays theirs.',
    done: 'The second account is closed.',
    asks: 'Page of the account that closes',
    about: ['no_page', 'no_change', 'closed', 'no_details'],
    restates: `They go on with @${handle}, and @${WORDS_SLOT} closes.`,
    reason: `How you know that both are theirs. ${LOGGED}`,
    notices: [
      { title: 'What this account reads', notice: stays },
      { title: 'What the second account reads', notice: closes },
    ],
  };
}

export interface Corrections {
  /** Who invited them; null when it cannot be corrected any more. */
  inviter: PageActionView | null;
  /** They and their inviter are one person; null without a referral that counts. */
  onePerson: ActionView | null;
  /** The codes of theirs that can go to somebody else. */
  codes: PageActionView[];
  /** What stays as it is, and why. */
  stays: string[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** What can be put right about who invited them, and about their codes (T48, P13, P33). */
export function corrections(
  creator: Pick<CreatorProfile, 'handle' | 'standing' | 'joinedAt' | 'codes' | 'referral'>,
  reading: Reading,
): Corrections {
  const { handle, standing, joinedAt, codes, referral } = creator;
  const page = `@${handle}`;
  const inviter = referral && `@${referral.by.handle}`;
  const notices = accountNotices(reading);
  const closed = standing === 'closed';
  const days = terms.referral_correction_days;
  const late = reading.now.getTime() > joinedAt.getTime() + days * DAY_MS;
  const sold = codes.some((one) => one.sold);
  const stays = closed
    ? null
    : referral?.voided
      ? 'The referral is void for good, so nobody else can count as their inviter.'
      : sold
        ? 'They have had a sale, so who invited them stays as it is (Creator Terms 36.10).'
        : late
          ? `They joined more than ${days} days ago, so who invited them stays as it is (Creator Terms 36.10).`
          : null;

  const correct = (): PageActionView => ({
    change: 'correct-referral',
    body: { from: referral?.by.id ?? null },
    label: 'Correct who invited them',
    title: `Correct who invited ${page}`,
    says: `We have ${inviter ?? 'nobody'} down. Correct it only where that is a mistake, within ${days} days of their sign-up and before their first sale (Creator Terms 36.10). Whoever you name gets ${formatShare(terms.referral_bps)} of each sale with their code after sales tax and card fees.`,
    done: 'Who invited them is corrected.',
    asks: 'Page of who invited them',
    about: ['no_page'],
    restates: `${page} was invited by @${WORDS_SLOT}${inviter ? `, and not by ${inviter}` : ''}.`,
    reason: `What was wrong, and how you know. ${LOGGED}`,
    notices: [
      { title: 'What the new inviter reads', notice: notices.referral.given },
      ...(inviter ? [{ title: `What ${inviter} reads`, notice: notices.referral.taken }] : []),
    ],
  });

  const move = ({ code, primary }: CreatorProfile['codes'][number]): PageActionView => {
    // As `issueCodeIn` gives them one: another that they have, or a new one.
    const left = codes.find((one) => one.code !== code)?.code ?? null;
    const theirs = closed
      ? ' The account is closed, so nobody gets a new code instead.'
      : left === null
        ? ` ${page} gets a new code right away: a T or a Y and five digits.`
        : ` ${page} ${primary ? `shares ${left} from then on` : `goes on with ${left}`}.`;
    return {
      change: 'move-code',
      body: { code },
      label: `Move ${code} to another creator`,
      title: `Move ${code} to another creator`,
      says: `Only when ${code} is the name of a well-known channel that belongs to somebody else, and never had a credited sale (Creator Terms 6.7).${
        closed ? ' Or for its owner, who came back with a new account.' : ''
      }${theirs} The other one shares it from now on, and the code that they had keeps working.`,
      done: `${code} has moved.`,
      asks: 'Page of who gets it',
      about: ['no_page'],
      restates: `${code} goes from ${page} to @${WORDS_SLOT}.`,
      reason: `Whose name it is, and how you know. ${LOGGED}`,
      notices: [
        ...(closed
          ? []
          : [
              {
                title: `What ${page} reads`,
                notice: notices.codeMoved(code, {
                  code: left ?? WORDS_MISSING,
                  isNew: left === null,
                  works: standing === 'open',
                }),
              },
            ]),
        { title: 'What the other one reads', notice: notices.codeReceived(code) },
      ],
    };
  };

  return {
    inviter: closed || stays ? null : correct(),
    onePerson:
      referral && inviter && !referral.voided
        ? action({
            change: 'void-referral',
            body: { from: referral.by.id },
            label: 'Void the referral',
            title: `Are ${inviter} and ${page} one person?`,
            says: `Then no sale with a code of ${page} pays ${inviter} a referral share any more. This is for good. Tell ${inviter} first what you found, and give them ${NOTICE_DAYS.explain} days to explain (Creator Terms 36.24), unless they told us themselves.`,
            done: 'The referral is void.',
            destructive: true,
            choice: {
              field: 'shows',
              label: 'What shows it',
              options: (Object.keys(SHOWS_ONE_PERSON) as OnePerson[]).map((shows) => ({
                value: shows,
                ...SHOWS_ONE_PERSON[shows],
                notice: notices.onePerson(shows),
              })),
            },
            reason: `What you found, and what they said to it. ${LOGGED}`,
          })
        : null,
    codes: codes.filter((one) => !one.sold).map(move),
    stays: [
      ...(stays ? [stays] : []),
      ...codes
        .filter((one) => one.sold)
        .map(({ code }) => `${code} has had a sale, so it stays theirs (Creator Terms 6.9).`),
    ],
  };
}
