import { CREATOR_COPIES_FOR, E3_PER_HOUR, MAX_ACTIVE_DEVICES } from '@sp/config';
import {
  countPlaytesters,
  e3Outlook,
  listGameCopies,
  listReviewCopies,
  PLAYTEST_MAX_DAYS,
  playtestReach,
  playtestReadiness,
  type GameCopies,
  type ReviewCopy,
} from '@sp/db';
import { formatDate } from '@sp/ui/format';
import type { Metadata } from 'next';
import Link from 'next/link';

import styles from '../../../../../console-ui/console.module.css';
import {
  GiveReviewCopy,
  PlaytestList,
  ReviewCopyTable,
  type GameCopiesRow,
  type PlaytestNews,
  type ReviewCopyRow,
} from '../../../../../console-ui/free-copies';
import copies from '../../../../../console-ui/free-copies.module.css';
import { requireConsoleViewer } from '../../../../../lib/console-viewer';
import { webSql } from '../../../../../lib/db';
import { readerDateContext } from '../../../../../lib/reader';

export const metadata: Metadata = { title: 'Free copies · Console · StreamerPay' };

/** Review copies on the page, the newest. */
const SHOWN = 200;

/** What people have heard of each game's playtest that runs, or what telling them would do. */
async function newsOfPlaytests(
  games: readonly GameCopies[],
): Promise<ReadonlyMap<string, PlaytestNews>> {
  const sql = webSql();
  const now = new Date();
  const running = games.filter(({ status }) => status === 'playtest');
  const reach = await playtestReach(sql, now);
  const news = new Map<string, PlaytestNews>();
  for (const { slug, playtestToldAt, playtestEndsAt } of running) {
    if (playtestToldAt) {
      const { creators = 0, leads = 0 } = reach.find((one) => one.slug === slug) ?? {};
      news.set(slug, { told: true, creators, leads });
      continue;
    }
    const { build, wording } = await playtestReadiness(sql, slug, now);
    news.set(slug, {
      told: false,
      missing: build ? (wording ? null : 'wording') : 'build',
      leads: await e3Outlook(sql, { endsAt: playtestEndsAt ?? now, now }),
    });
  }
  return news;
}

/**
 * Free copies of the games (plan 4.1, 9.2, T36, 14.2): each game's playtest, whom we tell of it, and
 * the review copies. Creators have theirs without anyone giving them.
 */
export default async function FreeCopiesPage() {
  await requireConsoleViewer();
  const sql = webSql();
  const [games, playtesters, given, dates] = await Promise.all([
    listGameCopies(sql),
    countPlaytesters(sql),
    // One more than the page shows, to know whether there are any.
    listReviewCopies(sql, SHOWN + 1),
    readerDateContext(),
  ]);
  const news = await newsOfPlaytests(games);
  const moment = new Intl.DateTimeFormat(dates.locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: dates.timeZone,
  });
  const gameRow = ({ playtestEndsAt, playtestToldAt: _, ...game }: GameCopies): GameCopiesRow => ({
    ...game,
    end: playtestEndsAt && {
      label: moment.format(playtestEndsAt),
      at: playtestEndsAt.toISOString(),
    },
    news: news.get(game.slug) ?? null,
  });
  const copyRow = ({ id, email, game, ...copy }: ReviewCopy): ReviewCopyRow => ({
    id,
    email,
    game,
    given: formatDate(copy.givenAt, dates),
    note: [copy.givenBy ?? 'A founder', copy.reason].filter(Boolean).join(': '),
    state: copy.endedAt ? 'ended' : copy.used ? 'used' : 'unused',
    detail: copy.endedAt
      ? formatDate(copy.endedAt, dates)
      : copy.used
        ? `${copy.devices} of ${MAX_ACTIVE_DEVICES} devices`
        : null,
  });
  return (
    <div className={styles.page}>
      <p className="t-body-sm">
        <Link href="/console/games" className="sp-tap">
          Games
        </Link>{' '}
        / Free copies
      </p>
      <h1 className="t-h2">Free copies</h1>
      <p className={`t-body ${styles.muted}`}>
        {CREATOR_COPIES_FOR === 'full_tier'
          ? 'A creator gets a copy of each game at full tier'
          : 'Every creator has a copy of each game as soon as their account works'}
        , and keeps it until the account is closed. Playtest copies and review copies start here.
      </p>
      <section className={styles.section} aria-labelledby="playtests">
        <h2 className="t-h3" id="playtests">
          Playtests
        </h2>
        <p className={`t-body-sm ${styles.muted}`}>
          While a playtest is open, creators at full tier with a verified channel have a playtest
          copy, which gets the builds of the playtest channel. Nobody hears of a playtest before you
          send the invitations.
        </p>
        <PlaytestList
          games={games.map(gameRow)}
          playtesters={playtesters}
          maxDays={PLAYTEST_MAX_DAYS}
          leadsAnHour={E3_PER_HOUR}
        />
      </section>
      <section className={styles.section} aria-labelledby="review-copies">
        <div className={copies.header}>
          <h2 className="t-h3" id="review-copies">
            Review copies
          </h2>
          <GiveReviewCopy games={games} devices={MAX_ACTIVE_DEVICES} />
        </div>
        <p className={`t-body-sm ${styles.muted}`}>
          For reviewers and journalists. One that nobody has activated can be taken back; one in use
          ends only as section 14 of the Game Licence says.
        </p>
        <ReviewCopyTable rows={given.slice(0, SHOWN).map(copyRow)} />
        {given.length > SHOWN ? (
          <p className={`t-body-sm ${styles.muted}`}>These are the newest {SHOWN}.</p>
        ) : null}
      </section>
    </div>
  );
}
