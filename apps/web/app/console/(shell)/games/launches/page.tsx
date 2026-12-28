import { E3_PER_HOUR, LAUNCH_MAIL_HOURS, USUAL_LAUNCH_MAIL_HOURS } from '@sp/config';
import {
  approvedSequenceVariants,
  e3LaunchOutlook,
  gameLaunches,
  LAUNCH_STEPS,
  listGameCopies,
  SEQUENCE_STEP_ATTEMPTS,
} from '@sp/db';
import { Banner } from '@sp/ui/components';
import type { Metadata } from 'next';
import Link from 'next/link';

import styles from '../../../../../console-ui/console.module.css';
import { LaunchList } from '../../../../../console-ui/launches';
import { requireConsoleViewer } from '../../../../../lib/console-viewer';
import { webSql } from '../../../../../lib/db';
import { launchRow } from '../../../../../lib/launch-view';
import { readerDateContext } from '../../../../../lib/reader';

export const metadata: Metadata = { title: 'Launches · Console · StreamerPay' };

/** Putting a game on sale, and how far the news of it has come (plan 9.5, 14.2, 15 Launch gate). */
export default async function LaunchesPage() {
  await requireConsoleViewer();
  const sql = webSql();
  const now = new Date();
  const [launches, given, approved, leads, dates] = await Promise.all([
    gameLaunches(sql, { now, maxAttempts: SEQUENCE_STEP_ATTEMPTS }),
    listGameCopies(sql),
    approvedSequenceVariants(sql, Object.values(LAUNCH_STEPS)),
    e3LaunchOutlook(sql, now),
    readerDateContext(),
  ]);
  const playtestCopies = new Map(given.map(({ slug, playtest }) => [slug, playtest]));
  const unworded = Object.values(LAUNCH_STEPS).filter(
    (step) => !approved.some((variant) => variant.step === step),
  );
  return (
    <div className={styles.page}>
      <p className="t-body-sm">
        <Link href="/console/games" className="sp-tap">
          Games
        </Link>{' '}
        / Launches
      </p>
      <h1 className="t-h2">Launches</h1>
      <p className={`t-body ${styles.muted}`}>
        Putting a game on sale opens its checkout, ends its playtest and closes its notify-me list.
        Everybody on that list gets one email about it.
      </p>
      {unworded.length > 0 ? (
        <Banner
          inColumn
          level="warning"
          message={
            unworded.length === 2
              ? 'Neither wording of the launch email is approved. Nobody gets it before.'
              : unworded[0] === LAUNCH_STEPS.withCode
                ? 'The launch email with a streamer’s code has no approved wording. Whoever a streamer brought waits for it.'
                : 'The launch email without a code has no approved wording. Whoever came by themselves waits for it.'
          }
          link={{ href: '/console/messages', label: 'Messages' }}
          dismissible={false}
        />
      ) : null}
      <LaunchList
        games={launches.map((game) => launchRow(game, playtestCopies.get(game.slug) ?? 0, dates))}
        hours={LAUNCH_MAIL_HOURS}
        usualHours={USUAL_LAUNCH_MAIL_HOURS}
        leads={leads}
        leadsAnHour={E3_PER_HOUR}
      />
    </div>
  );
}
