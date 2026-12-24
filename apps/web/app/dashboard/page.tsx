import { isPreLaunch, listStoreGames } from '@sp/db';
import { creatorPagePath, gamePath } from '@sp/domain';
import { CodeChip, CopyField } from '@sp/ui/components';
import type { Metadata } from 'next';

import styles from '../../dashboard-ui/dashboard.module.css';
import { TAGGED_LINK_ID } from '../../dashboard-ui/places';
import { TaggedLinkMaker } from '../../dashboard-ui/tagged-link-maker';
import { dashboardCreator } from '../../lib/dashboard-viewer';
import { webSql } from '../../lib/db';
import { webPublicOrigin } from '../../lib/env';

export const metadata: Metadata = {
  title: 'Home · StreamerPay',
  robots: { index: false, follow: false },
};

/**
 * Dashboard Home (plan 9.3, 9.4, design 7.3): the code, each game's link and the creator's own
 * page with it, and the maker of tagged links.
 */
export default async function DashboardHome() {
  const { code, handle } = await dashboardCreator();
  const games = await listStoreGames(webSql());
  const origin = webPublicOrigin();
  return (
    <div className={styles.page}>
      <h1 className="t-h2">Home</h1>
      <section className={styles.section} aria-labelledby="code">
        <h2 id="code" className="t-h4">
          Your code
        </h2>
        <p>
          <CodeChip code={code} />
        </p>
      </section>
      <section className={styles.section} aria-labelledby="links">
        <h2 id="links" className="t-h4">
          Your links
        </h2>
        <ul className={styles.links}>
          {games.map((game) => (
            <li key={game.slug} data-game-link={game.slug}>
              <span className={styles.linkName}>
                <span className={styles.dot} data-game={game.slug} aria-hidden="true" />
                <span className="t-body">{game.title}</span>
                {isPreLaunch(game) ? (
                  <span className={`t-body-sm ${styles.quiet}`}>Notify-me link</span>
                ) : null}
              </span>
              <CopyField
                label={`Link for ${game.title}`}
                value={`${origin}${gamePath(game.slug, { code })}`}
              />
            </li>
          ))}
          <li data-page-link="">
            <span className={styles.linkName}>
              <span className={styles.dot} aria-hidden="true" />
              <span className="t-body">Your page</span>
              <span className={`t-body-sm ${styles.quiet}`}>All your links in one</span>
            </span>
            <CopyField label="Link to your page" value={`${origin}${creatorPagePath(handle)}`} />
          </li>
        </ul>
      </section>
      <section id={TAGGED_LINK_ID} className={styles.section} aria-labelledby="tagged-link-title">
        <div className={styles.heading}>
          <h2 id="tagged-link-title" className="t-h4">
            Make a tagged link
          </h2>
          <p className={`t-body ${styles.quiet}`}>
            Give each video or panel its own tag, and you can tell which one sends people.
          </p>
        </div>
        <TaggedLinkMaker
          origin={origin}
          code={code}
          games={games.map(({ slug, title }) => ({ slug, title }))}
        />
      </section>
    </div>
  );
}
