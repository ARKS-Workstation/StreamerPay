import type { Metadata } from 'next';
import Link from 'next/link';

import { AssistantOffer } from '../../../help-ui/assistant';
import styles from '../../../help-ui/help.module.css';
import { HelpSearchField } from '../../../help-ui/search-field';
import { WriteToUs } from '../../../help-ui/write-to-us';
import layout from '../../../legal-ui/legal.module.css';
import { HELP_GROUPS, HELP_PATH, helpPages, helpPath } from '../../../lib/help';
import { HELP_SEARCH, searchHelp } from '../../../lib/help-search';

type Search = Promise<Record<string, string | string[] | undefined>>;

/** What was searched for, or nothing. */
const asked = async (search: Search): Promise<string> => {
  const { q } = await search;
  return typeof q === 'string' ? q.trim().slice(0, HELP_SEARCH.maxLength) : '';
};

export async function generateMetadata({
  searchParams,
}: {
  searchParams: Search;
}): Promise<Metadata> {
  const query = await asked(searchParams);
  return {
    title: `${query ? `“${query}” · ` : ''}Help · StreamerPay`,
    description: 'Downloads, activation, devices, refunds, payments and creator codes.',
    alternates: { canonical: HELP_PATH },
    ...(query ? { robots: { index: false, follow: true } } : {}),
  };
}

function Topics() {
  const pages = helpPages();
  return HELP_GROUPS.map(({ title, names }) => (
    <section key={title} className={styles.group}>
      <h2 className="t-label">{title}</h2>
      <ul className={styles.topics}>
        {names.map((name) => {
          const page = pages.find((one) => one.name === name);
          return page ? (
            <li key={name}>
              <Link href={helpPath(name)} className="t-h4 sp-tap">
                {page.title}
              </Link>
              <p className="t-body-sm">{page.summary}</p>
            </li>
          ) : null;
        })}
      </ul>
    </section>
  ));
}

function Finds({ query }: { query: string }) {
  const finds = searchHelp(query);
  const many = finds.length === 1 ? '1 answer' : `${finds.length} answers`;
  return (
    <section className={styles.group} aria-labelledby="finds">
      <h2 id="finds" className="t-h3">
        {finds.length > 0 ? `${many} for “${query}”` : `Nothing matches “${query}”`}
      </h2>
      {finds.length > 0 ? (
        <ol className={styles.finds}>
          {finds.map((find) => (
            <li key={find.href}>
              <Link href={find.href} className="t-h4 sp-tap">
                {find.title}
              </Link>
              <p className="t-body">{find.excerpt}</p>
              <p className={`t-body-sm ${styles.where}`}>{find.pageTitle}</p>
            </li>
          ))}
        </ol>
      ) : (
        <p className="t-body">Try one or two other words, or pick a topic below.</p>
      )}
    </section>
  );
}

/** `/help` (design 7.3): a search field and the assistant, every help page, and a person at the end. */
export default async function HelpIndexPage({ searchParams }: { searchParams: Search }) {
  const query = await asked(searchParams);
  return (
    <div className={layout.page} data-help="index">
      <h1 className="t-h1">Help</h1>
      <HelpSearchField path={HELP_PATH} query={query} maxLength={HELP_SEARCH.maxLength} />
      {query ? <Finds query={query} /> : null}
      <div className={styles.offer}>
        <AssistantOffer
          words="Or ask our AI assistant. It answers from these pages, and can look up your orders."
          question={query}
        />
      </div>
      <Topics />
      <WriteToUs offered />
    </div>
  );
}
