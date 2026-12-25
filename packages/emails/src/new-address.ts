import type { CompanyIdentity } from '@sp/config';

import type { ConfirmEmailProps } from './templates/confirm';

/**
 * The email to a creator's new address, as a Confirm (design 10.2): they gave it to us because ours
 * no longer reach the old one, and it counts once they open the link where they are signed in.
 */
export function newAddressConfirmation({
  company,
  origin,
  email,
  confirmUrl,
}: {
  company: CompanyIdentity;
  origin: string;
  /** The new address, which this goes to. */
  email: string;
  confirmUrl: string;
}): ConfirmEmailProps {
  return {
    company,
    origin,
    kind: 'opt-in',
    subject: 'Confirm your new email address',
    preheader: 'Confirm, and our emails come here from now on.',
    request: `You asked us to write to you at ${email} from now on. Open the link in the browser you're signed in with.`,
    action: { label: 'Confirm', href: confirmUrl },
  };
}
