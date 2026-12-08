import { SIGN_IN_CODE_SECONDS, type CompanyIdentity } from '@sp/config';

import { BaseLayout } from '../base-layout';
import { MonoBlock, Paragraph } from '../parts';

export interface CodeEmailProps {
  company: CompanyIdentity;
  origin?: string;
  /** The one line of context: what the code is for. */
  context: string;
  /** The six digits. */
  code: string;
}

const minutes = SIGN_IN_CODE_SECONDS / 60;

/** The subject: the code itself stays out of it, off lock screens and notification previews. */
export const CODE_SUBJECT = 'Your StreamerPay sign-in code';
/** The preheader: what the subject leaves out. */
export const CODE_PREHEADER = `It expires in ${minutes} minutes.`;

/**
 * Code (design 10.2): a buyer's sign-in code. One line of context, the code in JetBrains Mono at
 * 32px with 0.3em tracking on surface-2, and how long it lasts (`SIGN_IN_CODE_SECONDS`, the same
 * value the sign-in enforces). No button. Transactional: no unsubscribe link.
 */
export function CodeEmail({ company, origin, context, code }: CodeEmailProps) {
  if (!/^\d{6}$/.test(code)) throw new RangeError('A sign-in code is six digits.');
  return (
    <BaseLayout
      subject={CODE_SUBJECT}
      preheader={CODE_PREHEADER}
      company={company}
      {...(origin ? { origin } : {})}
    >
      <Paragraph>{context}</Paragraph>
      <MonoBlock code>{code}</MonoBlock>
      <Paragraph secondary>
        It expires in {minutes} minutes. If you didn&apos;t ask for it, ignore this email.
      </Paragraph>
    </BaseLayout>
  );
}
