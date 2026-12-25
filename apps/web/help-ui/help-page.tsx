import { isPreLaunch, listGameNeeds } from '@sp/db';
import { gamePath } from '@sp/domain';
import Link from 'next/link';

import { SiteLink } from '../chrome/site-link';
import { BlockView, type Fill } from '../legal-ui/legal-text';
import layout from '../legal-ui/legal.module.css';
import { OnThisPage } from '../legal-ui/on-this-page';
import { SectionLinks } from '../legal-ui/section-links';
import { webSql } from '../lib/db';
import {
  HELP_PATH,
  helpValue,
  helpValues,
  REQUIREMENTS_SLOT,
  type HelpPage as Page,
} from '../lib/help';
import { Requirements } from '../storefront/requirements';
import styles from './help.module.css';
import { WriteToUs } from './write-to-us';

/** What each game in the store needs, from the same rows as the table on its own page. */
async function EveryGameNeeds() {
  const games = await listGameNeeds(webSql());
  return (
    <div className={styles.games}>
      {games.map((game) => (
        <div key={game.slug} className={styles.game} data-game-needs={game.slug}>
          <h3 className="t-h3">
            <SiteLink href={gamePath(game.slug)} className="sp-tap">
              {game.title}
            </SiteLink>
          </h3>
          <Requirements requirements={game.requirements} preLaunch={isPreLaunch(game)} />
        </div>
      ))}
    </div>
  );
}

/**
 * One help page (design 7.3): the layout of the legal texts, a 680px column with its sections
 * listed beside it from `xl` and folded under its head below that, and a person at the end.
 */
export function HelpPageView({ page }: { page: Page }) {
  const values = helpValues();
  const fill: Fill = (name) => ({ kind: 'text', value: helpValue(values, name) });
  const insets = page.slots.includes(REQUIREMENTS_SLOT)
    ? { [REQUIREMENTS_SLOT]: <EveryGameNeeds /> }
    : {};
  const sections = page.sections.map(({ id, number, title }) => ({ id, number, title }));
  return (
    <div className={layout.page} data-help={page.name} data-listed="">
      <OnThisPage sections={sections} />
      <article className={`t-body-lg ${layout.text}`} aria-labelledby="help-title">
        <header className={layout.head}>
          <p className="t-body-sm">
            <Link href={HELP_PATH} className="sp-tap">
              All help pages
            </Link>
          </p>
          <h1 id="help-title" className="t-h1">
            {page.title}
          </h1>
          <p className={layout.summary}>{page.summary}</p>
          <details className={layout.folded}>
            <summary className="t-body">On this page</summary>
            <SectionLinks sections={sections} />
          </details>
        </header>
        {page.sections.map((section) => (
          <section key={section.id} aria-labelledby={section.id}>
            <h2 id={section.id} className="t-h2">
              {section.title}
            </h2>
            {section.blocks.map((block, at) => (
              <BlockView key={at} block={block} fill={fill} insets={insets} />
            ))}
          </section>
        ))}
        <WriteToUs />
      </article>
    </div>
  );
}
