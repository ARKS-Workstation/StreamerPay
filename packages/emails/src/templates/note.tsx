import type { CompanyIdentity } from '@sp/config';
import { Fragment } from 'react';

import { BaseLayout } from '../base-layout';
import { MonoBlock, Paragraph, PrimaryButton } from '../parts';

export interface NoteEmailProps {
  company: CompanyIdentity;
  origin?: string;
  subject: string;
  preheader: string;
  /** Two to five short paragraphs (design 10.2). */
  paragraphs: readonly string[];
  /** Text to paste, set apart in mono (the missing-link fix), its line breaks kept. */
  paste?: string;
  /** The one button: "Sign in with Twitch or YouTube" in E1-E3, "Open your dashboard" in nudges. */
  button: { label: string; href: string };
  /** The founder's first name. */
  signature: string;
  /** Every Note is commercial mail: lead emails, nudges and invite asks (plan 3.7). */
  unsubscribeUrl: string;
}

/**
 * Note (design 10.2): a personal note for lead emails E1-E3, nudges and invite asks. The wordmark
 * small at the top, two to five short paragraphs, an optional block to paste, one button, a
 * founder's first name, the footer. No hero image.
 */
export function NoteEmail({
  company,
  origin,
  subject,
  preheader,
  paragraphs,
  paste,
  button,
  signature,
  unsubscribeUrl,
}: NoteEmailProps) {
  if (paragraphs.length < 2 || paragraphs.length > 5) {
    throw new RangeError(`A Note has 2 to 5 paragraphs, not ${paragraphs.length} (design 10.2).`);
  }
  return (
    <BaseLayout
      subject={subject}
      preheader={preheader}
      company={company}
      unsubscribeUrl={unsubscribeUrl}
      {...(origin ? { origin } : {})}
    >
      {paragraphs.map((paragraph, i) => (
        <Paragraph key={i}>{paragraph}</Paragraph>
      ))}
      {paste ? (
        <MonoBlock>
          {paste.split('\n').map((line, i) => (
            <Fragment key={i}>
              {i > 0 ? <br /> : null}
              {line}
            </Fragment>
          ))}
        </MonoBlock>
      ) : null}
      <PrimaryButton href={button.href}>{button.label}</PrimaryButton>
      <Paragraph>{signature}</Paragraph>
    </BaseLayout>
  );
}
