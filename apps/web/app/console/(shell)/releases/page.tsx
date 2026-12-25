import { liveReleases, registeredReleases } from '@sp/db';
import type { Metadata } from 'next';
import Link from 'next/link';
import { z } from 'zod';

import styles from '../../../../console-ui/console.module.css';
import { LiveReleases, RegisteredReleases } from '../../../../console-ui/releases';
import { requireConsoleViewer } from '../../../../lib/console-viewer';
import { webSql } from '../../../../lib/db';
import { readerDateContext } from '../../../../lib/reader';
import { liveRow, RELEASE_REFUSED, releaseRow } from '../../../../lib/release-view';
import { webReleaseKeys } from '../../../../lib/releases';

export const metadata: Metadata = { title: 'Releases · Console · StreamerPay' };

const PAGE = 50;

/**
 * The releases (plan 8.4, 14.2): what players of each channel have, until when its manifest is good,
 * and every build that `release-cli` registered. A founder publishes one here: a new build, one that
 * everyone has to have, or the way back to an older one, as its signed manifest says.
 */
export default async function ReleasesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireConsoleViewer();
  const before = z.uuid().safeParse((await searchParams).before).data ?? null;
  const sql = webSql();
  const [live, registered, dates] = await Promise.all([
    liveReleases(sql),
    // One more than the page shows, to know whether there are older ones.
    registeredReleases(sql, { limit: PAGE + 1, before }),
    readerDateContext(),
  ]);
  const keys = webReleaseKeys();
  const reader = { keys, now: new Date(), dates };
  const shown = registered.slice(0, PAGE);
  const last = registered.length > PAGE ? shown.at(-1) : undefined;
  return (
    <div className={styles.page}>
      <h1 className="t-h2">Releases</h1>
      <p className={`t-body ${styles.muted}`}>
        Builds come from <code className="t-mono-sm">release-cli</code>, which signs each one with
        the offline release key. Nothing reaches a player before you publish it here. The command
        asks for a release token, which you make under <Link href="/console/account">Account</Link>.
      </p>
      {live.length > 0 ? (
        <section className={styles.section} aria-labelledby="live">
          <h2 className="t-h3" id="live">
            What players have
          </h2>
          <LiveReleases
            rows={live.map((release) => liveRow(release, reader))}
            signingKey={keys.current}
          />
        </section>
      ) : null}
      <section className={styles.section} aria-labelledby="registered">
        <h2 className="t-h3" id="registered">
          Registered releases
        </h2>
        <p className={`t-body-sm ${styles.muted}`}>
          A release can go out once its file was found to be the one that was signed.
        </p>
        <RegisteredReleases
          rows={shown.map((release) => releaseRow(release, reader))}
          refusals={RELEASE_REFUSED}
        />
        <nav className={styles.pager} aria-label="Pages">
          {before ? (
            <Link href="/console/releases" className="sp-tap">
              Newest
            </Link>
          ) : null}
          {last ? (
            <Link href={`/console/releases?before=${last.id}`} className="sp-tap">
              Older releases
            </Link>
          ) : null}
        </nav>
      </section>
    </div>
  );
}
