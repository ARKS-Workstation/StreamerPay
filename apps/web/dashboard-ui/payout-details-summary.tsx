import { NOTICE_DAYS } from '@sp/config';
import type { PayoutDetails } from '@sp/db';
import { payoutDayAfter } from '@sp/domain';
import { NOTICES_PATH, PAYOUT_DETAILS_PATH } from '@sp/domain/links';
import { ButtonLink } from '@sp/ui/components';
import { formatDate, formatTime, type DateContext } from '@sp/ui/format';
import Link from 'next/link';
import type { ReactNode } from 'react';

import styles from './settings.module.css';

type Current = NonNullable<PayoutDetails['current']>;

/**
 * A name of which enough is left to see that it is theirs, or that it is not: "M••• L•••". The whole of
 * it is nowhere on their pages, since many streamers are known by their channel alone, and whoever got
 * into the Twitch or Google account would read it.
 */
export const maskedName = (name: string): string =>
  name
    .split(' ')
    .map((word) => `${[...word][0] ?? ''}•••`)
    .join(' ');

function OnHold() {
  return (
    <>
      Your payouts are on hold. <Link href={NOTICES_PATH}>Our notice</Link> says why, and what
      happens next. If we wrote to you, please answer.
    </>
  );
}

function Returned() {
  return (
    <>
      We couldn’t pay to this account. <Link href={NOTICES_PATH}>Our notice</Link> says why. Check
      these details with your bank, and give us the right ones.
    </>
  );
}

/** What is so with details that nobody is paid by yet, or not again (Creator Terms 16.5 to 16.10). */
function Standing({ current, reader }: { current: Current; reader: DateContext }) {
  const { state, onHold, heldUntil, countsFrom } = current;
  const day = (at: Date) => formatDate(at, reader);
  const counts = countsFrom
    ? `from ${day(countsFrom)}`
    : `${NOTICE_DAYS.bankChange} days after that email`;
  const notes: [string, ReactNode][] = [
    ['returned', state === 'returned' ? <Returned /> : null],
    ['held', onHold && state !== 'blocked' ? <OnHold /> : null],
    [
      'blocked',
      state === 'blocked'
        ? 'We can’t send payouts to this country yet. Your money stays on record in your name until the law lets us pay it.'
        : null,
    ],
    [
      'unconfirmed',
      state === 'unconfirmed'
        ? `Open the link in our email, and we use this account from then on. Without it, we do ${counts}.`
        : null,
    ],
    [
      'checking',
      state === 'checking'
        ? 'We check every new payee before we pay them. You don’t need to do anything.'
        : null,
    ],
    [
      'new',
      heldUntil && (state === 'ready' || state === 'checking')
        ? `These details are new, so we don’t pay to them before ${day(heldUntil)}. We prepare the first payouts after that on ${day(payoutDayAfter(heldUntil))}.`
        : null,
    ],
  ];
  return notes.map(([key, says]) =>
    says ? (
      <p key={key} className="t-body">
        {says}
      </p>
    ) : null,
  );
}

/** A payout on its way to the account that they had before (16.7), here and behind the link. */
export function PayoutUnderWay({ ending }: { ending: ReactNode }) {
  return (
    <>
      One payout is on its way to {ending} already. Keep that account open until it has arrived. If
      it isn’t yours, reply to one of our emails right away.
    </>
  );
}

/** Said wherever a change begins (design 7.3). */
export const CHANGE_HOLDS = `Changing bank details holds your next payout for ${NOTICE_DAYS.bankChange} days. If we prepare the monthly payouts in that time, yours goes out with the next ones.`;

/**
 * The bank account somebody is paid to, as Settings shows it (design 7.3): whose it is, as far as they
 * can tell, and its last characters, whether it can be paid to, a payout that still goes to another, a
 * change that waits for its link, and the way to the form.
 */
export function PayoutDetailsSummary({
  details: { current, waiting, underWay },
  reader,
}: {
  details: PayoutDetails;
  reader: DateContext;
}) {
  return (
    <>
      {current ? (
        <>
          <dl className={styles.facts} data-payout-details={current.state}>
            <dt className="t-body-sm">Name</dt>
            <dd className="t-body">{maskedName(current.name)}</dd>
            <dt className="t-body-sm">Account</dt>
            <dd className="t-mono">•••• {current.ending}</dd>
          </dl>
          <Standing current={current} reader={reader} />
        </>
      ) : (
        <p className="t-body" data-payout-details="none">
          We pay you by bank transfer, and don’t know your account yet.
        </p>
      )}
      {underWay ? (
        <p className="t-body" data-payout-details="under-way">
          <PayoutUnderWay ending={<span className="t-mono">•••• {underWay}</span>} />
        </p>
      ) : null}
      {waiting ? (
        <p className="t-body" data-payout-details="waiting">
          Somebody signed in to your account asked us to pay to{' '}
          <span className="t-mono">•••• {waiting.ending}</span> instead. It counts once you confirm
          it through the link in our email, by {formatDate(waiting.until, reader)},{' '}
          {formatTime(waiting.until, reader)}. If that wasn’t you, leave the link alone and reply to
          that email right away.
        </p>
      ) : null}
      <ButtonLink href={PAYOUT_DETAILS_PATH}>
        {current ? 'Change bank details' : 'Add bank details'}
      </ButtonLink>
      {current && current.state !== 'unconfirmed' ? (
        <p className={`t-body-sm ${styles.quiet}`}>{CHANGE_HOLDS}</p>
      ) : null}
    </>
  );
}

const OPEN_FIRST =
  'You have money waiting, and your new bank details don’t count yet. Open the link in our email first, or we can’t pay it out.';

type LastPayoutProblem = 'no_account' | 'returned' | 'blocked' | 'link_waits' | 'unconfirmed';

/**
 * What stands in the way of the last payout when somebody closes their account (30.5 (d)): afterwards
 * there is no page to give bank details on. Null when it can go out, or none is due.
 */
export function lastPayoutProblem(
  { asked, current, waiting }: PayoutDetails,
  /** They have earned something that was not paid out yet, or may have. */
  owed: boolean,
): {
  problem: LastPayoutProblem;
  /** It goes out all the same, only later or to another account than they may think. */
  payable: boolean;
  says: ReactNode;
} | null {
  if (!owed || !asked) return null;
  if (!current) {
    return {
      ...{ problem: 'no_account', payable: false },
      says: (
        <>
          You have money waiting, and we don’t know your bank account.{' '}
          <Link href={PAYOUT_DETAILS_PATH}>Add your bank details</Link> first, or we can’t pay it
          out.
        </>
      ),
    };
  }
  if (current.state === 'blocked') {
    return {
      ...{ problem: 'blocked', payable: false },
      says: waiting
        ? OPEN_FIRST
        : 'You have money waiting, and we can’t send payouts to your country yet. It stays on record in your name until the law lets us pay it.',
    };
  }
  if (current.state === 'returned') {
    return {
      ...{ problem: 'returned', payable: false },
      says: waiting ? (
        OPEN_FIRST
      ) : (
        <>
          You have money waiting, and we couldn’t pay to the account we have.{' '}
          <Link href={PAYOUT_DETAILS_PATH}>Give us the right bank details</Link> first, or we can’t
          pay it out.
        </>
      ),
    };
  }
  if (current.state === 'unconfirmed') {
    return {
      ...{ problem: 'unconfirmed', payable: true },
      says: `You have money waiting, and your bank details aren’t confirmed yet. Open the link in our email first. Without it, your last payout waits until ${NOTICE_DAYS.bankChange} days after that email.`,
    };
  }
  if (waiting) {
    return {
      ...{ problem: 'link_waits', payable: true },
      says: 'You have money waiting, and your new bank details don’t count yet. Open the link in our email first. If you close your account before that, your last payout goes to the account we have now.',
    };
  }
  return null;
}
