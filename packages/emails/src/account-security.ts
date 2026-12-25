import type { CompanyIdentity } from '@sp/config';

import type { ConfirmEmailProps } from './templates/confirm';

/**
 * What the owner of a streamer's account hears about it in case it was not them (plan 13; design 10.2
 * Confirm). Each asks for a reply, since whoever did it may be signed in to the dashboard as well.
 */

interface About {
  company: CompanyIdentity;
  origin: string;
  /** The address that this goes to. */
  email: string;
}

/** A closed account came back, on another address than this one. */
export function cameBack({ company, origin, email }: About): ConfirmEmailProps {
  return {
    ...{ company, origin, kind: 'security' },
    subject: 'Your StreamerPay account is open again',
    preheader: 'Our emails go to another address from now on.',
    request: `Your account was closed. Now somebody signed in with the Twitch or Google account that it had, and it’s open again. That Twitch or Google account has another email address, so our emails go there from now on, and not to ${email}. If that was you, there’s nothing to do.`,
  };
}
