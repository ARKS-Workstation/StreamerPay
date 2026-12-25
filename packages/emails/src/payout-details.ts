import { NOTICE_DAYS, type CompanyIdentity } from '@sp/config';

import type { ConfirmEmailProps } from './templates/confirm';

/**
 * The email about new bank details, as a Confirm (design 10.2; plan 7.4, Creator Terms 16.6 and 16.9).
 * It goes to the address that we have, so it also tells the streamer when it was not them who gave them.
 *
 * - **A change** counts once somebody opens the link who is signed in to the account.
 * - **The first details** count with the link as well, and without it 7 days after this email went out.
 */
export function payoutDetailsConfirmation({
  company,
  origin,
  email,
  ending,
  first,
  sameAccount,
  confirmUrl,
}: {
  company: CompanyIdentity;
  origin: string;
  /** The account's address, which this goes to. */
  email: string;
  /** The last characters of the new account's number. */
  ending: string;
  /** Nothing counted before these. */
  first: boolean;
  /** It is the bank account that we pay to now: only the name, the country or the branch changes. */
  sameAccount: boolean;
  confirmUrl: string;
}): ConfirmEmailProps {
  const about = { company, origin, kind: 'security' } as const;
  if (first) {
    return {
      ...about,
      subject: 'Confirm your bank details',
      preheader: 'Your payouts go to this account.',
      request: `You gave us the bank account your payouts go to, from ${email}. Open the link in the browser you’re signed in with, and we use it from now on. If you don’t, we use it ${NOTICE_DAYS.bankChange} days after this email.`,
      details: [{ label: 'Account', value: `•••• ${ending}` }],
      action: { label: 'Confirm', href: confirmUrl, works: 'The link works until then.' },
    };
  }
  return {
    ...about,
    subject: 'Confirm your new bank details',
    preheader: 'Your payouts go to the new account once you confirm.',
    request: `You asked to change your bank details, from ${email}. ${
      sameAccount
        ? 'It’s the account we pay to now, with another name, country or bank branch.'
        : 'It’s another account than the one we pay to now.'
    } Open the link in the browser you’re signed in with.`,
    details: [{ label: sameAccount ? 'Account' : 'New account', value: `•••• ${ending}` }],
    action: { label: 'Confirm', href: confirmUrl },
  };
}
