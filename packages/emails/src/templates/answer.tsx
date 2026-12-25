import type { CompanyIdentity } from '@sp/config';

import { BaseLayout } from '../base-layout';
import { Paragraph } from '../parts';
import { PlainText, previewOf } from '../plain-text';

export interface AnswerEmailProps {
  company: CompanyIdentity;
  origin?: string;
  subject: string;
  /** The answer as the founder sent it, every slot filled; an empty line starts a paragraph. */
  text: string;
  /** The founder's first name. */
  signature: string;
  /** The hosts whose links become links; an answer carries no others (`checkDraft`). */
  ourHosts: readonly string[];
  /** Not commercial mail, but whoever gets it may want no more of the others (plan 3.7). */
  unsubscribeUrl: string;
}

/**
 * A founder's answer to someone who wrote to us (plan 11.3, P22): a Note (design 10.2) without its
 * button, in as many paragraphs as the answer takes. It does not quote what they wrote, since
 * anyone can write from anyone's address.
 */
export function AnswerEmail({
  company,
  origin,
  subject,
  text,
  signature,
  ourHosts,
  unsubscribeUrl,
}: AnswerEmailProps) {
  return (
    <BaseLayout
      subject={subject}
      preheader={previewOf(text)}
      company={company}
      unsubscribeUrl={unsubscribeUrl}
      {...(origin ? { origin } : {})}
    >
      <PlainText text={text} ourHosts={ourHosts} />
      <Paragraph>{signature}</Paragraph>
    </BaseLayout>
  );
}
