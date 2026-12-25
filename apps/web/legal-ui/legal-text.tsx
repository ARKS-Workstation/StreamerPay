import { Banner, CopyBlock } from '@sp/ui/components';
import type { Metadata } from 'next';
import { Fragment, type ReactNode } from 'react';

import { SiteLink } from '../chrome/site-link';
import {
  LEGAL_PLACES,
  legalText,
  slotValues,
  writtenDay,
  type CodeAndPage,
  type LegalName,
  type SlotValue,
} from '../lib/legal';
import type { Block, Inline } from '../lib/legal-document';
import styles from './legal.module.css';
import { OnThisPage } from './on-this-page';
import { SectionLinks } from './section-links';

export type Fill = (name: string) => SlotValue;

/** A text's title and summary for search engines; a draft is kept out of them. */
export function legalMetadata(name: LegalName): Metadata {
  const document = legalText(name);
  return {
    title: `${document.title} · StreamerPay`,
    description: document.summary,
    alternates: { canonical: LEGAL_PLACES[name].path },
    ...(document.status === 'draft' ? { robots: { index: false, follow: true } } : {}),
  };
}

/** "Version 1.2 · In force from 31 January 2027", or when a draft was last changed. */
export function versionLine(document: ReturnType<typeof legalText>): string {
  return document.status === 'final' && document.effective
    ? `Version ${document.version} · In force from ${writtenDay(document.effective)}`
    : `Version ${document.version} · Changed ${writtenDay(document.updated)}`;
}

function Text({ parts, fill }: { parts: readonly Inline[]; fill: Fill }) {
  // Not in a sentence but all there is, as the address in a table: as tall as a finger needs.
  const tap = parts.length === 1 ? 'sp-tap' : undefined;
  return parts.map((part, at) => {
    const key = at;
    if (part.kind === 'text') {
      return part.strong ? <strong key={key}>{part.text}</strong> : part.text;
    }
    if (part.kind === 'link') {
      return part.href.startsWith('/') ? (
        <SiteLink key={key} href={part.href} className={tap}>
          {part.text}
        </SiteLink>
      ) : (
        <a key={key} href={part.href} className={tap}>
          {part.text}
        </a>
      );
    }
    const slot = fill(part.name);
    if (slot.kind === 'blank') {
      return (
        <mark key={key} className={styles.blank}>
          [{slot.label}]
        </mark>
      );
    }
    const value =
      slot.kind === 'link' ? (
        <a href={slot.href} className={tap}>
          {slot.value}
        </a>
      ) : (
        slot.value
      );
    return part.strong ? (
      <strong key={key}>{value}</strong>
    ) : (
      <Fragment key={key}>{value}</Fragment>
    );
  });
}

/** The plain words of a table's head, to name each cell where the table is stacked. */
const words = (parts: readonly Inline[]): string =>
  parts.map((part) => (part.kind === 'slot' ? '' : part.text)).join('');

/** More columns than this do not fit the 680px column: each row is stacked at every width. */
const TABLE_COLUMNS = 4;

/**
 * One block of a text. `insets` are what stands in place of a paragraph that is one slot and
 * nothing else, by the slot's name: the help pages put a table of our own there.
 */
export function BlockView({
  block,
  fill,
  insets,
}: {
  block: Block;
  fill: Fill;
  insets?: Readonly<Record<string, ReactNode>>;
}) {
  switch (block.kind) {
    case 'heading':
      return (
        <h3 className="t-h3">
          <Text parts={block.title} fill={fill} />
        </h3>
      );
    case 'paragraph': {
      const [only, ...rest] = block.text;
      const alone = only?.kind === 'slot' && rest.length === 0 ? only.name : null;
      if (alone && insets && alone in insets) return insets[alone];
      const line = alone ? fill(alone) : null;
      if (line?.kind === 'paste') return <CopyBlock label={line.label} value={line.value} />;
      return (
        <p>
          <Text parts={block.text} fill={fill} />
        </p>
      );
    }
    case 'clause':
      return (
        <p id={block.id} className={styles.clause}>
          <span className={styles.number}>{block.number}</span>{' '}
          <span>
            <Text parts={block.text} fill={fill} />
          </span>
        </p>
      );
    case 'list':
      return (
        <ul
          className={styles.list}
          data-marked={block.items.some((item) => item.mark) || undefined}
        >
          {block.items.map((item, at) => (
            <li key={at}>
              {item.mark ? <span className={styles.number}>{item.mark}</span> : null}{' '}
              <span>
                <Text parts={item.text} fill={fill} />
              </span>
            </li>
          ))}
        </ul>
      );
    case 'steps':
      return (
        <ol className={styles.steps}>
          {block.items.map((item, at) => (
            <li key={at}>
              <Text parts={item} fill={fill} />
            </li>
          ))}
        </ol>
      );
    case 'table': {
      const heads = block.head.map(words);
      // The roles stand because a stacked table loses them in some browsers.
      return (
        <table
          role="table"
          className={`t-body ${styles.table}`}
          data-stacked={block.head.length > TABLE_COLUMNS || undefined}
        >
          <thead role="rowgroup">
            <tr role="row">
              {block.head.map((cell, at) => (
                <th key={at} role="columnheader" scope="col">
                  <Text parts={cell} fill={fill} />
                </th>
              ))}
            </tr>
          </thead>
          <tbody role="rowgroup">
            {block.rows.map((row, r) => (
              <tr key={r} role="row">
                {row.map((cell, at) =>
                  at === 0 ? (
                    <th key={at} role="rowheader" scope="row">
                      <Text parts={cell} fill={fill} />
                    </th>
                  ) : (
                    <td key={at} role="cell" data-label={heads.length > 2 ? heads[at] : undefined}>
                      <Text parts={cell} fill={fill} />
                    </td>
                  ),
                )}
              </tr>
            ))}
          </tbody>
        </table>
      );
    }
  }
}

/**
 * A legal or company text (design 7.3 Help pages): its version and date under the title, a DRAFT
 * banner until it is final, then the text in a 680px column with its sections listed beside it.
 * What is not known yet about the company shows as a marked blank. `reader` is the creator whose
 * code belongs in the lines to paste.
 */
export function LegalText({ name, reader }: { name: LegalName; reader?: CodeAndPage | null }) {
  const document = legalText(name);
  const fill = slotValues(document.effective, undefined, undefined, reader);
  const listed = document.sections.length > 3;
  const sections = document.sections.map(({ id, number, title }) => ({ id, number, title }));
  return (
    <div className={styles.page} data-legal={name} data-listed={listed || undefined}>
      {listed ? <OnThisPage sections={sections} /> : null}
      <article className={`t-body-lg ${styles.text}`} aria-labelledby="legal-title">
        <header className={styles.head}>
          <h1 id="legal-title" className="t-h1">
            {document.title}
          </h1>
          <p className={`t-body-sm ${styles.version}`}>{versionLine(document)}</p>
          {document.status === 'draft' ? (
            <div className={styles.draft} data-draft="">
              <Banner
                level="warning"
                dismissible={false}
                message="DRAFT. A lawyer hasn’t approved this text yet, and it can still change."
              />
            </div>
          ) : null}
          <p className={styles.summary}>{document.summary}</p>
          {listed ? (
            <details className={styles.folded}>
              <summary className="t-body">On this page</summary>
              <SectionLinks sections={sections} />
            </details>
          ) : null}
        </header>
        {document.intro.map((block, at) => (
          <BlockView key={at} block={block} fill={fill} />
        ))}
        {document.sections.map((section) => (
          <section key={section.id} aria-labelledby={section.id}>
            <h2 id={section.id} className="t-h2">
              {section.number ? `${section.number}. ` : ''}
              {section.title}
            </h2>
            {section.blocks.map((block, at) => (
              <BlockView key={at} block={block} fill={fill} />
            ))}
          </section>
        ))}
      </article>
    </div>
  );
}
