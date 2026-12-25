import { CONFIRM_LINK_SECONDS, type CompanyIdentity } from '@sp/config';

import { BaseLayout } from '../base-layout';
import { Details, Paragraph, PrimaryButton } from '../parts';

export interface ConfirmEmailProps {
  company: CompanyIdentity;
  origin?: string;
  subject: string;
  preheader: string;
  /** One line: what was asked for, and by which address. */
  request: string;
  /** Codes and masked numbers, shown in mono (`•••• 4821`). */
  details?: readonly { label: string; value: string }[];
  /**
   * The one button when an action is needed: "Confirm", and how long its link works, for one that does
   * not work for `CONFIRM_LINK_SECONDS`.
   */
  action?: { label: string; href: string; works?: string };
  /**
   * `opt-in` (notify-me double opt-in, a bank-detail change confirmation) or `security` (a notice
   * such as "your bank details changed", sent to the old address): they close differently.
   */
  kind: 'opt-in' | 'security';
  /** Lead and launch opt-ins are commercial and carry it (plan 3.7); security notices do not. */
  unsubscribeUrl?: string;
}

const hours = CONFIRM_LINK_SECONDS / 3600;

const CLOSING = {
  'opt-in': "If this wasn't you, ignore this email.",
  security: "If this wasn't you, reply to this email right away.",
} as const;

/**
 * Confirm (design 10.2): notify-me double opt-in (plan 9.5), bank-detail change confirmation
 * (plan 7.4, P10) and security notices (plan 13). One line saying what was asked for and by which
 * address, the details in mono, one button when an action is needed with how long its link works
 * (`CONFIRM_LINK_SECONDS`, or in words of its own), and the closing line for its kind.
 */
export function ConfirmEmail({
  company,
  origin,
  subject,
  preheader,
  request,
  details,
  action,
  kind,
  unsubscribeUrl,
}: ConfirmEmailProps) {
  return (
    <BaseLayout
      subject={subject}
      preheader={preheader}
      company={company}
      {...(origin ? { origin } : {})}
      {...(unsubscribeUrl ? { unsubscribeUrl } : {})}
    >
      <Paragraph>{request}</Paragraph>
      {details && details.length > 0 ? <Details rows={details} /> : null}
      {action ? (
        <>
          <PrimaryButton href={action.href}>{action.label}</PrimaryButton>
          <Paragraph secondary>{action.works ?? `The link works for ${hours} hours.`}</Paragraph>
        </>
      ) : null}
      <Paragraph secondary>{CLOSING[kind]}</Paragraph>
    </BaseLayout>
  );
}
