import type { CompanyIdentity } from '@sp/config';
import {
  digestSubject,
  FounderDigestEmail,
  renderEmail,
  type FounderDigestContent,
} from '@sp/emails';

import type { Mailer } from './email';
import { mailFounder } from './founder-mail';

export interface DigestEmailOptions {
  mailer: Mailer;
  company: CompanyIdentity;
  /** PUBLIC_ORIGIN, where the console and the email fonts are. */
  origin: string;
}

/** Sends one founder the digest of `week` (its Monday); throws when it should be tried again. */
export type DigestSender = (
  to: string,
  digest: FounderDigestContent,
  week: string,
) => Promise<'delivered' | 'unreachable'>;

/**
 * The weekly digest's sender (plan 14.2, P36 part 3): the week and a hash of the address are in the
 * idempotency key, so a run that failed halfway sends nobody a second copy.
 */
export function founderDigestSender({ mailer, company, origin }: DigestEmailOptions): DigestSender {
  return async (to, digest, week) => {
    const { html, text } = await renderEmail(
      <FounderDigestEmail
        company={company}
        origin={origin}
        digest={digest}
        queueUrl={new URL('/console/queue', origin).href}
      />,
    );
    return mailFounder(mailer, to, {
      subject: digestSubject(digest),
      html,
      text,
      key: `digest:${week}`,
      tag: 'digest',
    });
  };
}
