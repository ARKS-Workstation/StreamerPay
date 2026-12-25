import { listGameDetection } from '@sp/db';
import type { Metadata } from 'next';
import Link from 'next/link';

import styles from '../../../../console-ui/console.module.css';
import { GameList } from '../../../../console-ui/games';
import { requireConsoleViewer } from '../../../../lib/console-viewer';
import { webSql } from '../../../../lib/db';

export const metadata: Metadata = { title: 'Games · Console · StreamerPay' };

/** How each game's Twitch streams are found (plan 10.1, 14.2): its IDs, and its names in titles. */
export default async function GamesPage() {
  await requireConsoleViewer();
  const rows = await listGameDetection(webSql());
  return (
    <div className={styles.page}>
      <h1 className="t-h2">Games</h1>
      <p className={`t-body ${styles.muted}`}>
        A Twitch stream counts as one of our games by its category, by a name in its title, or by
        the streamer’s own code in its title. Nothing is kept about any other stream.
      </p>
      <GameList rows={rows} />
      <p className="t-body-sm">
        <Link href="/console/games/copies" className="sp-tap">
          Playtests and free copies
        </Link>
      </p>
      <p className="t-body-sm">
        <Link href="/console/games/launches" className="sp-tap">
          Launches
        </Link>
      </p>
    </div>
  );
}
