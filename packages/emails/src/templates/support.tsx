import type { CompanyIdentity } from '@sp/config';
import { Fragment } from 'react';

import { BaseLayout } from '../base-layout';
import { Paragraph, Rule, SmallPrint, Subtitle } from '../parts';
import { PlainText, previewOf } from '../plain-text';
import { paragraphsOf } from './lead-note';

export interface SupportEmailProps {
  company: CompanyIdentity;
  origin?: string;
  subject: string;
  /** The answer as the founder sent it, every slot filled; an empty line starts a paragraph. */
  text: string;
  /** The founder's first name. */
  signature: string;
  /** The hosts whose links become links; an answer carries no others (`checkDraft`). */
  ourHosts: readonly string[];
  /** What it answers, if they wrote it on our own pages. */
  answers: string | null;
  /** It tells them of a decision, such as one about their licence, and answers nothing. */
  notice?: boolean;
}

/** The most of their own words that is repeated: enough to know what they had asked. */
const QUOTED_MAX = 1_000;

function quoteOf(text: string): string {
  if (text.length <= QUOTED_MAX) return text;
  return `${text.slice(0, QUOTED_MAX).replace(/\s*\S*$/, '')}…`;
}

/**
 * A founder's answer to somebody who wrote to support (plan 14.1): a Note (design 10.2) without its
 * button. It is about their own purchase or account, so it has no unsubscribe link, as a receipt
 * has none. Under it stands what they had written, since days may lie between the two.
 */
export function SupportEmail({
  company,
  origin,
  subject,
  text,
  signature,
  ourHosts,
  answers,
  notice = false,
}: SupportEmailProps) {
  return (
    <BaseLayout
      subject={subject}
      preheader={previewOf(text)}
      company={company}
      {...(origin ? { origin } : {})}
    >
      <PlainText text={text} ourHosts={ourHosts} />
      <Paragraph>{signature}</Paragraph>
      <SmallPrint>
        {`${notice ? '' : 'Not solved? '}Answer this email and leave its subject as it is. A person reads it.`}
      </SmallPrint>
      {answers ? (
        <>
          <Rule />
          <Subtitle>What you wrote</Subtitle>
          {paragraphsOf(quoteOf(answers)).map((paragraph, i) => (
            <SmallPrint key={i}>
              {paragraph.split('\n').map((line, j) => (
                <Fragment key={j}>
                  {j > 0 ? <br /> : null}
                  {line}
                </Fragment>
              ))}
            </SmallPrint>
          ))}
        </>
      ) : null}
    </BaseLayout>
  );
}
