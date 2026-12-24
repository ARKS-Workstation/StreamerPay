import type { CompanyIdentity } from '@sp/config';

import type { ConfirmEmailProps } from './templates/confirm';

export interface NotifyConfirmation {
  company: CompanyIdentity;
  origin: string;
  gameTitle: string;
  /** The address that was signed up, and that this goes to. */
  email: string;
  /** Where the button goes; null when the address is on the game's list already. */
  confirmUrl: string | null;
  unsubscribeUrl: string;
}

/**
 * The one email a notify-me sign-up gets (plan 9.5), as a Confirm (design 10.2): it asks to confirm,
 * or says that the address is on the list already. The form answers both the same, so only the
 * owner of an address learns whether it was.
 */
export function notifyConfirmation({
  company,
  origin,
  gameTitle,
  email,
  confirmUrl,
  unsubscribeUrl,
}: NotifyConfirmation): ConfirmEmailProps {
  const asked = `You asked to hear when ${gameTitle} launches, from ${email}.`;
  const shared = { company, origin, kind: 'opt-in' as const, unsubscribeUrl };
  return confirmUrl === null
    ? {
        ...shared,
        subject: `You're on the list for ${gameTitle}`,
        preheader: "There's nothing to confirm.",
        request: `${asked} You're on the list already, and we'll email you when it's out.`,
      }
    : {
        ...shared,
        subject: `Confirm you want to hear when ${gameTitle} launches`,
        preheader: "Confirm, and we'll email you once, when it's out.",
        request: asked,
        action: { label: 'Confirm', href: confirmUrl },
      };
}
