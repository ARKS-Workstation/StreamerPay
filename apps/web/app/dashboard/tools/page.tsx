import { terms } from '@sp/config';
import { freeCopies, isPreLaunch } from '@sp/db';
import { textKit } from '@sp/domain';
import { Tabs } from '@sp/ui/components';
import Link from 'next/link';

import styles from '../../../dashboard-ui/dashboard.module.css';
import { TextKitParts } from '../../../dashboard-ui/text-kit';
import { dashboardCreator, dashboardGames } from '../../../lib/dashboard-viewer';
import { webSql } from '../../../lib/db';
import { webPublicOrigin } from '../../../lib/env';
import { LEGAL_PLACES } from '../../../lib/legal';
import { privatePageMetadata } from '../../../lib/metadata';

export const metadata = privatePageMetadata('Tools');

/** Dashboard Tools (plan 9.4, 9.9): the texts to paste with each game, code and link included. */
export default async function ToolsPage() {
  const { creatorId, code } = await dashboardCreator();
  const [games, free] = await Promise.all([dashboardGames(), freeCopies(webSql(), creatorId)]);
  const origin = webPublicOrigin();
  return (
    <div className={styles.page}>
      <h1 className="t-h2">Tools</h1>
      <section className={styles.section} aria-labelledby="text-kit">
        <div className={styles.heading}>
          <h2 id="text-kit" className="t-h4">
            Text to paste
          </h2>
          <p className={`t-body ${styles.quiet}`}>
            Your code and links are already in it. Make it sound like you, and keep the line about
            your commission. The{' '}
            <Link href={LEGAL_PLACES.disclosure.path}>disclosure guidelines</Link> say where it
            goes.
          </p>
        </div>
        <Tabs
          label="Game"
          items={games.map((game) => ({
            value: game.slug,
            label: game.title,
            content: (
              <TextKitParts
                game={game.title}
                kit={textKit({
                  game,
                  code,
                  origin,
                  preLaunch: isPreLaunch(game),
                  cheaper: terms.code_discount_bps > 0,
                  freeCopy: free.has(game.slug),
                })}
              />
            ),
          }))}
        />
      </section>
    </div>
  );
}
