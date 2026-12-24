import { decidedQueueItems } from '@sp/db';
import type { Metadata } from 'next';
import Link from 'next/link';

import styles from '../../../../../console-ui/console.module.css';
import { QueueList } from '../../../../../console-ui/queue';
import queue from '../../../../../console-ui/queue.module.css';
import { requireConsoleViewer } from '../../../../../lib/console-viewer';
import { webSql } from '../../../../../lib/db';
import { queueFormat, queueRow } from '../../../../../lib/queue';
import { readerDateContext } from '../../../../../lib/reader';

export const metadata: Metadata = { title: 'Decided items · Console · StreamerPay' };

const PAGE = 50;

/** What was decided, by a founder or by an item's own rule, the latest first (plan 14.2, P36). */
export default async function DecidedItemsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireConsoleViewer();
  const { before } = await searchParams;
  const [items, dates] = await Promise.all([
    // One more than a page, to know whether an older page has any.
    decidedQueueItems(webSql(), {
      limit: PAGE + 1,
      ...(typeof before === 'string' ? { before } : {}),
    }),
    readerDateContext(),
  ]);
  const format = queueFormat(dates);
  const shown = items.slice(0, PAGE);
  const last = shown.at(-1);
  return (
    <div className={styles.page}>
      <p className="t-body-sm">
        <Link href="/console/queue" className="sp-tap">
          Queue
        </Link>{' '}
        / Decided
      </p>
      <h1 className="t-h2">Decided items</h1>
      {shown.length > 0 ? (
        <QueueList
          rows={shown.map((item) => queueRow(item, format))}
          picked={null}
          shown={null}
          label="Decided items"
        />
      ) : (
        <p className={`t-body ${styles.muted}`}>
          {before ? 'Nothing older.' : 'Nothing has been decided yet.'}
        </p>
      )}
      <nav className={queue.pager} aria-label="Pages">
        {before ? (
          <Link href="/console/queue/decided" className="sp-tap">
            Latest
          </Link>
        ) : null}
        {items.length > PAGE && last ? (
          <Link href={`/console/queue/decided?before=${last.id}`} className="sp-tap">
            Older
          </Link>
        ) : null}
      </nav>
    </div>
  );
}
