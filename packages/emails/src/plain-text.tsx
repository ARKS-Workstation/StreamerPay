import { Fragment, type ReactNode } from 'react';

import { ownLinks } from './draft-check';
import { InlineLink, Paragraph } from './parts';
import { paragraphsOf } from './templates/lead-note';

/** The longest preview line, about what an inbox shows. */
const PREVIEW_MAX = 120;

/** The start of a text, as an inbox would show it. */
export function previewOf(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  if (line.length <= PREVIEW_MAX) return line;
  return `${line.slice(0, PREVIEW_MAX).replace(/\s*\S*$/, '')}…`;
}

/** One line of a text, with our own links to click on. */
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

/** A plain text in as many paragraphs as it takes, its line breaks kept; only our links work. */
export function PlainText({ text, ourHosts }: { text: string; ourHosts: readonly string[] }) {
  return paragraphsOf(text).map((paragraph, i) => (
    <Paragraph key={i}>
      {paragraph.split('\n').map((line, j) => (
        <Fragment key={j}>
          {j > 0 ? <br /> : null}
          {linked(line, ourHosts)}
        </Fragment>
      ))}
    </Paragraph>
  ));
}
