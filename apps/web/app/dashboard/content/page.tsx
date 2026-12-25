import { youTubeState } from '@sp/db';
import { ButtonLink } from '@sp/ui/components';
import Link from 'next/link';

import { AddVideo } from '../../../dashboard-ui/add-video';
import { ContentRows } from '../../../dashboard-ui/content-rows';
import content from '../../../dashboard-ui/content.module.css';
import styles from '../../../dashboard-ui/dashboard.module.css';
import { EmptySection } from '../../../dashboard-ui/empty-section';
import { YouTubeDropped } from '../../../dashboard-ui/youtube-dropped';
import { contentRows, pageNumber } from '../../../lib/content';
import { dashboardCreator, dashboardGames, hidePrivate } from '../../../lib/dashboard-viewer';
import { webSql } from '../../../lib/db';
import { CHANNEL_CHECK_PATH } from '../../../lib/join';
import { privatePageMetadata } from '../../../lib/metadata';
import { readerDateContext } from '../../../lib/reader';

export const metadata = privatePageMetadata('Content');

/** Rows on a page. */
const PAGE = 20;
const address = (page: number) => `/dashboard/content${page > 1 ? `?page=${page}` : ''}`;

/**
 * Dashboard Content (plan 9.4, design 7.2): the creator's streams and videos with one of our
 * games, whether the link of each works, and its own link to copy (9.3). Under them, a video we
 * could not spot can be added, or a YouTube channel connected.
 */
export default async function ContentPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string | string[] }>;
}) {
  const creator = await dashboardCreator();
  const page = pageNumber((await searchParams).page);
  const [dates, hide] = await Promise.all([readerDateContext(), hidePrivate()]);
  const [{ rows, more }, youtube, games] = await Promise.all([
    contentRows(creator, { skip: (page - 1) * PAGE, limit: PAGE, reader: { dates, hide } }),
    youTubeState(webSql(), { creatorId: creator.creatorId, now: new Date() }),
    dashboardGames(),
  ]);
  return (
    <div className={styles.page}>
      <div className={styles.heading}>
        <h1 className="t-h2">Content</h1>
        {rows.length > 0 ? (
          <p className={`t-body ${styles.quiet}`}>
            Your streams and videos with our games. Give each one its own link, and you can tell
            which one sends people.
          </p>
        ) : null}
      </div>
      <YouTubeDropped youtube={youtube} />
      <div className={styles.section}>
        {rows.length > 0 ? (
          <ContentRows rows={rows} dates={dates} label="Your streams and videos" />
        ) : page > 1 ? (
          <p className={`t-body ${styles.quiet}`}>Nothing older.</p>
        ) : (
          <EmptySection section="content" />
        )}
        {page > 1 || more ? (
          <nav className={content.pages} aria-label="Pages">
            {page > 1 ? (
              <Link href={address(page - 1)} className="t-body sp-tap">
                Newer
              </Link>
            ) : null}
            {more ? (
              <Link href={address(page + 1)} className="t-body sp-tap">
                Older
              </Link>
            ) : null}
          </nav>
        ) : null}
      </div>
      {youtube.connected ? (
        <section className={styles.section} aria-labelledby="add-video">
          <div className={styles.heading}>
            <h2 id="add-video" className="t-h4">
              Add a video
            </h2>
            <p className={`t-body ${styles.quiet}`}>
              We spot a video when its title, description or tags name one of our games. Does yours
              name none? Add it here.
            </p>
          </div>
          <AddVideo games={games.map(({ slug, title }) => ({ slug, title }))} />
        </section>
      ) : youtube.dropped ? null : (
        <section className={styles.section} aria-labelledby="connect-youtube">
          <div className={styles.heading}>
            <h2 id="connect-youtube" className="t-h4">
              On YouTube too?
            </h2>
            <p className={`t-body ${styles.quiet}`}>
              Connect your channel, and your videos with our games show up here as well.
            </p>
          </div>
          <div>
            <ButtonLink href={CHANNEL_CHECK_PATH}>Connect your YouTube channel</ButtonLink>
          </div>
        </section>
      )}
    </div>
  );
}
