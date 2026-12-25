import { listTakedowns, reportedPage, type PagePart, type ReportedPage } from '@sp/db';
import { creatorAvatarPath, creatorPagePath } from '@sp/domain';
import { Avatar, Button, StatusChip, TextField } from '@sp/ui/components';
import { formatDate, type DateContext } from '@sp/ui/format';
import { CircleCheck, CircleSlash } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';

import styles from '../../../../../console-ui/console.module.css';
import {
  PageParts,
  TakedownTable,
  type PagePartRow,
} from '../../../../../console-ui/page-takedowns';
import pages from '../../../../../console-ui/page-takedowns.module.css';
import { requireConsoleViewer } from '../../../../../lib/console-viewer';
import { webSql } from '../../../../../lib/db';
import { oneParam } from '../../../../../lib/join';
import { readerDateContext } from '../../../../../lib/reader';
import { reportedHandle } from '../../../../../lib/reported-handle';

export const metadata: Metadata = { title: 'Reported pages · Console · StreamerPay' };

/** Take-downs in the list, the latest. */
const SHOWN = 200;

const WHAT: Readonly<Record<PagePart, string>> = {
  page: 'The whole page',
  picture: 'The picture',
  video: 'A video',
};

/**
 * Creators' pages that somebody reported (Creator Terms 24.5, plan 14.2): a founder opens the page
 * by the address in the report, takes down what should not be there, or puts it back, and sees
 * everything that is down.
 */
export default async function ReportedPagesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireConsoleViewer();
  const asked = oneParam((await searchParams).page)?.trim() ?? '';
  const handle = reportedHandle(asked);
  const sql = webSql();
  const [found, down, dates] = await Promise.all([
    handle ? reportedPage(sql, handle) : null,
    // One more than the page shows, to know whether there are any.
    listTakedowns(sql, SHOWN + 1),
    readerDateContext(),
  ]);
  return (
    <div className={styles.page}>
      <p className="t-body-sm">
        <Link href="/console/creators">Creators</Link> / Reported pages
      </p>
      <h1 className="t-h2">Reported pages</h1>
      <p className={`t-body ${styles.muted}`}>
        Someone writes that a creator’s page uses a name, a picture or a video that belongs to
        somebody else, or that something on it breaks the law. Take down what should not be there,
        then tell the creator and whoever wrote to us what you decided, and why.
      </p>
      <form
        className={styles.searchForm}
        action="/console/creators/pages"
        method="get"
        role="search"
      >
        <TextField
          label="Page"
          name="page"
          defaultValue={asked}
          placeholder="Its address, or the name at its end"
          autoComplete="off"
          shortcut="/"
          {...(asked && !found ? { error: 'No creator has this page.' } : {})}
        />
        <Button type="submit">Open</Button>
      </form>
      {found ? <Reported page={found} dates={dates} /> : null}
      <section className={styles.section} aria-labelledby="taken-down">
        <h2 className="t-h3" id="taken-down">
          Taken down
        </h2>
        <TakedownTable
          rows={down.slice(0, SHOWN).map((row) => ({
            id: `${row.handle} ${row.part} ${row.videoId ?? ''}`,
            handle: row.handle,
            address: creatorPagePath(row.handle),
            what: WHAT[row.part],
            why: row.reason,
            since: formatDate(row.at, dates),
            by: row.by ?? 'A founder',
          }))}
        />
        {down.length > SHOWN ? (
          <p className={`t-body-sm ${styles.muted}`}>These are the latest {SHOWN}.</p>
        ) : null}
      </section>
    </div>
  );
}

/** Why nobody can open a page that no founder has taken down. */
const notOpen = (status: ReportedPage['status']) =>
  status === 'suspended'
    ? 'The account is suspended.'
    : status === 'closed'
      ? 'The account is closed.'
      : 'They have not finished signing up.';

function Reported({ page, dates }: { page: ReportedPage; dates: DateContext }) {
  const { handle, name, channels, status, email, open, hasPicture } = page;
  const address = creatorPagePath(handle);
  const rows = partsOf(page, dates);
  const pageDown = page.off.some(({ part }) => part === 'page');
  return (
    <section className={styles.section} aria-labelledby="reported" data-reported-page={handle}>
      <div className={pages.who}>
        <Avatar
          name={name}
          size={48}
          {...(open && hasPicture ? { src: creatorAvatarPath(handle) } : {})}
        />
        <h2 className="t-h3" id="reported">
          <bdi>{name}</bdi>
        </h2>
        {open ? (
          <StatusChip tone="success" label="Open" icon={CircleCheck} />
        ) : (
          <StatusChip tone="warning" label="Not open" icon={CircleSlash} />
        )}
      </div>
      <dl className={`t-body ${styles.facts} ${pages.facts}`}>
        <dt>Page</dt>
        <dd>
          {open ? (
            <a href={address} className="sp-tap">
              {address}
            </a>
          ) : (
            address
          )}
          {open || pageDown ? null : `. ${notOpen(status)}`}
        </dd>
        {channels.length > 0 ? (
          <>
            <dt>Channel</dt>
            {channels.map(({ url }) => (
              <dd key={url}>
                <a href={url} className="sp-tap">
                  {url.replace('https://www.', '')}
                </a>
              </dd>
            ))}
          </>
        ) : null}
        {email ? (
          <>
            <dt>Email</dt>
            <dd>
              <a href={`mailto:${email}`} className="sp-tap">
                {email}
              </a>
              <span className={styles.muted}>. No email goes out by itself.</span>
            </dd>
          </>
        ) : null}
      </dl>
      <PageParts handle={handle} name={name} address={address} parts={rows} />
    </section>
  );
}

/** Everything on the page, shown or down: the page itself, its picture, and its videos. */
function partsOf({ hasPicture, videos, off }: ReportedPage, dates: DateContext): PagePartRow[] {
  const downOf = (part: PagePart, videoId: string | null = null) => {
    const taken = off.find((one) => one.part === part && one.videoId === videoId);
    return taken ? { why: taken.reason, since: formatDate(taken.at, dates) } : null;
  };
  const picture = downOf('picture');
  const video = (id: string, title: string | null, publishedAt: Date | null): PagePartRow => ({
    part: 'video',
    videoId: id,
    label: title ?? 'Untitled video',
    published: publishedAt && formatDate(publishedAt, dates),
    down: downOf('video', id),
  });
  return [
    { part: 'page', videoId: null, label: WHAT.page, published: null, down: downOf('page') },
    ...(hasPicture || picture
      ? [
          {
            part: 'picture' as const,
            videoId: null,
            label: WHAT.picture,
            published: null,
            down: picture,
          },
        ]
      : []),
    ...videos.map(({ id, title, publishedAt }) => video(id, title, publishedAt)),
    ...off.flatMap(({ part, videoId, title, publishedAt }) =>
      part === 'video' && videoId !== null ? [video(videoId, title, publishedAt)] : [],
    ),
  ];
}
