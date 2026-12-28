import { MAX_ACTIVE_DEVICES } from '@sp/config';
import { isGone, libraryOf } from '@sp/db';
import { ACTIVATE_PATH, LIBRARY_PATH } from '@sp/domain';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';

import chrome from '../../../../chrome/chrome.module.css';
import { webSql } from '../../../../lib/db';
import { privatePageMetadata } from '../../../../lib/metadata';
import { readerDateContext } from '../../../../lib/reader';
import { currentSession } from '../../../../lib/session';
import { Devices } from '../../../../library-ui/devices';
import styles from '../../../../library-ui/library.module.css';

export const metadata: Metadata = privatePageMetadata('Your devices');

const SYSTEM = { windows: 'Windows', macos: 'macOS' } as const;

/** `/library/devices` (design 7.3 Manage devices): the devices that hold a place, game by game. */
export default async function DevicesPage() {
  const session = await currentSession(await headers());
  if (!session) redirect(LIBRARY_PATH);
  const [library, dates] = await Promise.all([
    libraryOf(webSql(), session.userId),
    readerDateContext(),
  ]);
  const games = library.filter((game) => !isGone(game));
  if (games.length === 0) redirect(LIBRARY_PATH);
  return (
    <div className={`${chrome.container} ${styles.library}`}>
      <header className={styles.head}>
        <p className="t-body-sm">
          <a href={LIBRARY_PATH} className="sp-tap">
            Your library
          </a>
        </p>
        <h1 className="t-h1">Your devices</h1>
        <p className={`t-body-lg ${styles.quiet}`}>
          Each game runs on up to {MAX_ACTIVE_DEVICES} devices at a time. Remove one to make room
          for another, which you <a href={ACTIVATE_PATH}>activate</a> with the code on its screen.
        </p>
      </header>
      {games.map(({ slug, title, devices, placesTaken }) => (
        <section key={slug} id={slug} aria-labelledby={`${slug}-title`} className={styles.ofGame}>
          <h2 id={`${slug}-title`} className="t-h3">
            {title}
          </h2>
          <p className={`t-body-sm ${styles.quiet}`}>
            {placesTaken} of {MAX_ACTIVE_DEVICES} places taken
          </p>
          <Devices
            game={title}
            dates={dates}
            rows={devices.map(({ id, name, platform, lastSeenAt }) => ({
              id,
              name,
              system: SYSTEM[platform],
              lastSeen: lastSeenAt.toISOString(),
            }))}
          />
        </section>
      ))}
    </div>
  );
}
