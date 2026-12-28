import { creatorMilestones, isPreLaunch, notifyCounts, takenOffPage, youTubeState } from '@sp/db';
import { CodeChip, CopyField, ShortcutHint } from '@sp/ui/components';
import { formatDate } from '@sp/ui/format';
import Link from 'next/link';

import { CallCard } from '../../dashboard-ui/call-card';
import styles from '../../dashboard-ui/dashboard.module.css';
import { FixLinks } from '../../dashboard-ui/fix-links';
import { InviteCard } from '../../dashboard-ui/invite-card';
import { LatestContent } from '../../dashboard-ui/latest-content';
import { LatestMoney } from '../../dashboard-ui/latest-money';
import { Unlocks } from '../../dashboard-ui/milestones';
import { NotifyCounts } from '../../dashboard-ui/notify-counts';
import { PageNotice } from '../../dashboard-ui/page-notice';
import { gameKey, TAGGED_LINK_ID } from '../../dashboard-ui/places';
import { RecapCard } from '../../dashboard-ui/recap-card';
import { TaggedLinkMaker } from '../../dashboard-ui/tagged-link-maker';
import { YouTubeDropped } from '../../dashboard-ui/youtube-dropped';
import { callOffer } from '../../lib/call-offer';
import { contentRows } from '../../lib/content';
import {
  creatorLink,
  dashboardCreator,
  dashboardGames,
  gameLink,
  hidePrivate,
} from '../../lib/dashboard-viewer';
import { webSql } from '../../lib/db';
import { webCompany, webPublicOrigin } from '../../lib/env';
import { fixLinkCards } from '../../lib/fix-links';
import { creatorInvite } from '../../lib/invites';
import { privatePageMetadata } from '../../lib/metadata';
import { unlockRows } from '../../lib/milestones';
import {
  balanceView,
  creatorMoney,
  invitedView,
  payoutBarView,
  saleRowView,
  seenView,
} from '../../lib/money';
import { takenDownWords } from '../../lib/page-takedowns';
import { readerDateContext } from '../../lib/reader';
import { recapPayoutLine, recapView } from '../../lib/recap';

export const metadata = privatePageMetadata('Home');

/** Rows of the latest sales and of the latest content: the others are on their own pages. */
const LATEST = 3;

/**
 * Dashboard Home (plan 9.3, 9.4, design 7.3): the links that are missing (10.4), a YouTube channel
 * that was dropped, the recap of the last stream (9.10), the code, each game's link and the creator's
 * own page with it, the maker of tagged links, the notify-me counters of the games that are not out
 * yet, their money once one is, their latest streams and videos, the invite card, for a few the offer
 * of a call (9.1, P35), and what they have reached so far (11.7).
 */
export default async function DashboardHome() {
  const { creatorId, code, handle } = await dashboardCreator();
  const [
    fixLinks,
    youtube,
    games,
    counts,
    money,
    latest,
    invite,
    callUrl,
    milestones,
    off,
    dates,
    hide,
  ] = await Promise.all([
    fixLinkCards(creatorId),
    youTubeState(webSql(), { creatorId, now: new Date() }),
    dashboardGames(),
    notifyCounts(webSql(), creatorId),
    creatorMoney(creatorId, { limit: LATEST, recap: true }),
    contentRows({ creatorId, code, handle }, { limit: LATEST }),
    creatorInvite({ creatorId, code }),
    callOffer(creatorId),
    creatorMilestones(webSql(), creatorId),
    takenOffPage(webSql(), creatorId),
    readerDateContext(),
    hidePrivate(),
  ]);
  const origin = webPublicOrigin();
  const reader = { dates, hide };
  const invited = invitedView(money, reader);
  const bar = payoutBarView(money, reader);
  const sales = money.sales.rows.map((row) => saleRowView(row, reader));
  // Before launch there is nothing to have, unless a game was on sale before.
  const canEarn = sales.length > 0 || money.balances.shares !== null || !games.every(isPreLaunch);
  return (
    <div className={styles.page}>
      <h1 className="t-h2">Home</h1>
      <FixLinks {...fixLinks} />
      <YouTubeDropped youtube={youtube} />
      {money.recap ? (
        <RecapCard
          recap={recapView(money.recap, reader)}
          payoutLine={recapPayoutLine(money, bar)}
        />
      ) : null}
      <section className={styles.section} aria-labelledby="code">
        <h2 id="code" className="t-h4">
          Your code
        </h2>
        <p>
          <CodeChip code={code} shortcut="c" />
        </p>
      </section>
      <section className={styles.section} aria-labelledby="links">
        <h2 id="links" className="t-h4">
          Your links
        </h2>
        <ul className={styles.links}>
          {games.map((game, at) => {
            const key = gameKey(at);
            return (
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
                  value={gameLink(game.slug, code)}
                  {...(key ? { shortcut: key } : {})}
                />
                {key ? (
                  <span className={styles.key}>
                    <ShortcutHint keys={[key]} />
                  </span>
                ) : null}
              </li>
            );
          })}
          <li data-page-link="">
            <span className={styles.linkName}>
              <span className={styles.dot} aria-hidden="true" />
              <span className="t-body">Your page</span>
              <span className={`t-body-sm ${styles.quiet}`}>All your links in one</span>
            </span>
            {off.some(({ part }) => part === 'page') ? null : (
              <CopyField label="Link to your page" value={creatorLink(handle)} />
            )}
            {off.length > 0 ? (
              <PageNotice
                taken={hide(
                  off.map((one) => ({
                    id: `${one.part} ${one.videoId ?? ''}`,
                    what: takenDownWords(one),
                    day: formatDate(one.at, dates),
                    why: one.reason,
                  })),
                )}
                contact={webCompany().contactEmail}
              />
            ) : null}
          </li>
        </ul>
      </section>
      <section id={TAGGED_LINK_ID} className={styles.section} aria-labelledby="tagged-link-title">
        <div className={styles.heading}>
          <h2 id="tagged-link-title" className={`t-h4 ${styles.keyed}`}>
            Make a tagged link
            <ShortcutHint keys={['t']} />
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
        <p className={`t-body-sm ${styles.quiet}`}>
          Titles, descriptions and comments with your link are ready to copy in{' '}
          <Link href="/dashboard/tools">Tools</Link>.
        </p>
      </section>
      <NotifyCounts counts={counts} />
      {canEarn ? (
        <LatestMoney
          balance={balanceView(money.balances, reader)}
          bar={bar}
          rows={sales}
          handle={handle}
          seen={seenView(money.seen, reader)}
        />
      ) : null}
      <LatestContent rows={latest.rows} dates={dates} />
      <InviteCard invite={invite} invited={invited} />
      {callUrl ? <CallCard url={callUrl} /> : null}
      <Unlocks rows={unlockRows(milestones, { code, dates })} />
    </div>
  );
}
