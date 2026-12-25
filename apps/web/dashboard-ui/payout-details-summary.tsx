import { NOTICE_DAYS } from '@sp/config';
import type { PayoutDetails } from '@sp/db';
import { PAYOUT_DETAILS_PATH } from '@sp/domain/links';
import { ButtonLink } from '@sp/ui/components';
import { formatDate, formatTime, type DateContext } from '@sp/ui/format';

import { countryName } from '../lib/countries';
import styles from './settings.module.css';

/** What is so with details that nobody is paid by yet, or not again (Creator Terms 16.5 to 16.7). */
function Standing({
  current,
  reader,
}: {
  current: NonNullable<PayoutDetails['current']>;
  reader: DateContext;
}) {
  if (current.state === 'returned') {
    return (
      <p className="t-body">
        The bank sent a payout back. Check these details with your bank, and give us the right ones.
      </p>
    );
  }
  if (current.state === 'blocked') {
    return (
      <p className="t-body">
        We can’t send payouts to this country yet. Your money stays on record in your name until the
        law lets us pay it.
      </p>
    );
  }
  const notes = [
    current.state === 'checking'
      ? 'We check every new payee before we pay them. You don’t need to do anything.'
      : null,
    current.heldUntil
      ? `These details are new, so your next payout waits until ${formatDate(current.heldUntil, reader)}.`
      : null,
  ].filter(Boolean);
  return notes.map((note) => (
    <p key={note} className="t-body">
      {note}
    </p>
  ));
}

/**
 * The bank account somebody is paid to, as Settings shows it (design 7.3): whose it is and its last
 * characters, whether it can be paid to, a change that waits for its link, and the way to the form.
 */
export function PayoutDetailsSummary({
  details: { current, waiting },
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
            <dd className="t-body">{current.name}</dd>
            <dt className="t-body-sm">Country</dt>
            <dd className="t-body">{countryName(current.country)}</dd>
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
      {waiting ? (
        <p className="t-body" data-payout-details="waiting">
          You asked us to pay to <span className="t-mono">•••• {waiting.ending}</span> instead. That
          counts once you open the link in our email, by {formatDate(waiting.until, reader)},{' '}
          {formatTime(waiting.until, reader)}.
        </p>
      ) : null}
      <ButtonLink href={PAYOUT_DETAILS_PATH}>
        {current ? 'Change bank details' : 'Add bank details'}
      </ButtonLink>
      {current ? (
        <p className={`t-body-sm ${styles.quiet}`}>
          Changing bank details holds your next payout for {NOTICE_DAYS.bankChange} days.
        </p>
      ) : null}
    </>
  );
}
