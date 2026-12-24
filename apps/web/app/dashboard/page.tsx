import { isPreLaunch, listStoreGames } from '@sp/db';
import { CodeChip, CopyField } from '@sp/ui/components';
import type { Metadata } from 'next';

import styles from '../../dashboard-ui/dashboard.module.css';
import { dashboardCreator } from '../../lib/dashboard-viewer';
import { webSql } from '../../lib/db';
import { webPublicOrigin } from '../../lib/env';

export const metadata: Metadata = {
  title: 'Home · StreamerPay',
  robots: { index: false, follow: false },
};

/** A game's page with the creator's code applied (plan 6.1): the link they put on stream. */
const codeLink = (slug: string, code: string) => `${webPublicOrigin()}/games/${slug}?code=${code}`;

/** Dashboard Home (plan 9.4, design 7.3): the code, and each game's link with it. */
export default async function DashboardHome() {
  const creator = await dashboardCreator();
  const games = await listStoreGames(webSql());
  return (
    <div className={styles.page}>
      <h1 className="t-h2">Home</h1>
      <section className={styles.section} aria-labelledby="code">
        <h2 id="code" className="t-h4">
          Your code
        </h2>
        <p>
          <CodeChip code={creator.code} />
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
                value={codeLink(game.slug, creator.code)}
              />
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
