import type { CompanyIdentity } from '@sp/config';

import type { ConfirmEmailProps } from './templates/confirm';

/**
 * The email about new bank details, as a Confirm (design 10.2; plan 7.4, Creator Terms 16.6 (b)): they
 * count once somebody opens the link who is signed in to the account. It goes to the address that we
 * have, so it also tells the streamer when it was not them who asked.
 */
export function payoutDetailsConfirmation({
  company,
  origin,
  email,
  ending,
  confirmUrl,
}: {
  company: CompanyIdentity;
  origin: string;
  /** The account's address, which this goes to. */
  email: string;
  /** The last characters of the new account's number. */
  ending: string;
  confirmUrl: string;
}): ConfirmEmailProps {
  return {
    company,
    origin,
    kind: 'security',
    subject: 'Confirm your new bank details',
    preheader: 'Your payouts go to the new account once you confirm.',
    request: `You asked to change the bank account your payouts go to, from ${email}. Open the link in the browser you’re signed in with.`,
    details: [{ label: 'New account', value: `•••• ${ending}` }],
    action: { label: 'Confirm', href: confirmUrl },
  };
}
