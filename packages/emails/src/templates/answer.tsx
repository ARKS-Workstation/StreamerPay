import type { CompanyIdentity } from '@sp/config';
import { Fragment, type ReactNode } from 'react';

import { BaseLayout } from '../base-layout';
import { ownLinks } from '../draft-check';
import { InlineLink, Paragraph } from '../parts';
import { paragraphsOf } from './lead-note';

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

/** The longest preview line, about what an inbox shows. */
const PREVIEW_MAX = 120;

/** The first line of the answer, as an inbox would show it. */
function previewOf(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  if (line.length <= PREVIEW_MAX) return line;
  return `${line.slice(0, PREVIEW_MAX).replace(/\s*\S*$/, '')}…`;
}

/** One line of the answer, with our own links to click on. */
function linked(line: string, ourHosts: readonly string[]): ReactNode {
  const parts: ReactNode[] = [];
  let from = 0;
  for (const { at, href } of ownLinks(line, ourHosts)) {
    parts.push(
      line.slice(from, at),
      <InlineLink key={at} href={href}>
        {href}
      </InlineLink>,
    );
    from = at + href.length;
  }
  return parts.length === 0 ? line : [...parts, line.slice(from)];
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
      {paragraphsOf(text).map((paragraph, i) => (
        <Paragraph key={i}>
          {paragraph.split('\n').map((line, j) => (
            <Fragment key={j}>
              {j > 0 ? <br /> : null}
              {linked(line, ourHosts)}
            </Fragment>
          ))}
        </Paragraph>
      ))}
      <Paragraph>{signature}</Paragraph>
    </BaseLayout>
  );
}
