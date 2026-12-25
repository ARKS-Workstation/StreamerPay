import { countDisputes, listDisputes, type DisputeView } from '@sp/db';
import type { Metadata } from 'next';
import Link from 'next/link';

import styles from '../../../../console-ui/console.module.css';
import { DisputeList } from '../../../../console-ui/disputes';
import imports from '../../../../console-ui/lead-import.module.css';
import { requireConsoleViewer } from '../../../../lib/console-viewer';
import { webSql } from '../../../../lib/db';
import { disputeRow, DISPUTES_PATH } from '../../../../lib/disputes';
import { oneParam } from '../../../../lib/join';
import { readerDateContext } from '../../../../lib/reader';

export const metadata: Metadata = { title: 'Disputes · Console · StreamerPay' };

const PAGE = 50;

const VIEWS: readonly { view: DisputeView; label: string }[] = [
  { view: 'open', label: 'Open' },
  { view: 'decided', label: 'Decided' },
];

/**
 * Payments that a buyer disputes at their bank (plan 6.7, 14.2): the open ones, whose answer is due
 * first, and behind a filter those that are decided. Each opens its own page.
 */
export default async function DisputesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireConsoleViewer();
  const query = await searchParams;
  const view: DisputeView = query.view === 'decided' ? 'decided' : 'open';
  const before = view === 'decided' ? (oneParam(query.before) ?? null) : null;
  const sql = webSql();
  const [disputes, counts, dates] = await Promise.all([
    // One more than a page, to know whether an older page has any.
    listDisputes(sql, { view, before, limit: PAGE + 1 }),
    countDisputes(sql),
    readerDateContext(),
  ]);
  const now = new Date();
  const shown = disputes.slice(0, PAGE);
  const last = view === 'decided' && disputes.length > PAGE ? shown.at(-1) : undefined;

  return (
    <div className={styles.page}>
      <h1 className="t-h2">Disputes</h1>
      <p className={`t-body ${styles.muted}`}>
        A buyer has asked their bank for the money back. We answer by ourselves within minutes: with
        our evidence if somebody activated or played the game, and otherwise by letting the buyer
        keep the money. You only have to do something where it says so.
      </p>
      <ul className={imports.filters} aria-label="Status">
        {VIEWS.map((one) => (
          <li key={one.view}>
            <Link
              className={`t-body-sm ${imports.filter}`}
              href={one.view === 'open' ? DISPUTES_PATH : `${DISPUTES_PATH}?view=${one.view}`}
              aria-current={one.view === view ? 'true' : undefined}
            >
              {one.label}{' '}
              <span className="t-mono-sm" data-count="">
                {counts[one.view]}
              </span>
            </Link>
          </li>
        ))}
      </ul>
      <DisputeList
        view={view}
        rows={shown.map((dispute) => disputeRow(dispute, dates, now))}
        older={before !== null}
      />
      {view === 'open' && disputes.length > PAGE ? (
        <p className={`t-body-sm ${styles.muted}`}>These are the first {PAGE}.</p>
      ) : null}
      {before || last ? (
        <nav className={`t-body-sm ${styles.buttonRow}`} aria-label="Pages">
          {before ? <Link href={`${DISPUTES_PATH}?view=decided`}>Newest</Link> : null}
          {last ? (
            <Link href={`${DISPUTES_PATH}?view=decided&before=${last.id}`}>Older</Link>
          ) : null}
        </nav>
      ) : null}
    </div>
  );
}
