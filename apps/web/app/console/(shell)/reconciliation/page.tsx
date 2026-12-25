import { balanceReadTo, lastCheckRuns, openQueueItems } from '@sp/db';
import { dayOf, lastMonth } from '@sp/domain';
import type { Metadata } from 'next';
import Link from 'next/link';

import styles from '../../../../console-ui/console.module.css';
import { LastLooks, LedgerExport, UnmatchedList } from '../../../../console-ui/reconciliation';
import { requireConsoleViewer } from '../../../../lib/console-viewer';
import { webSql } from '../../../../lib/db';
import { oneParam } from '../../../../lib/join';
import { consoleMoment } from '../../../../lib/leads';
import { readerDateContext } from '../../../../lib/reader';
import {
  EXPORT_PATH,
  lastLooks,
  RECONCILED,
  unmatchedRow,
  type RangeProblem,
} from '../../../../lib/reconciliation';

export const metadata: Metadata = { title: 'Reconciliation · Console · StreamerPay' };

/** The most that is listed at once; the queue has the rest. */
const SHOWN = 100;
const PROBLEMS: readonly RangeProblem[] = ['days', 'order', 'long'];

/**
 * Whether Stripe, our orders and the ledger say the same of the same money (plan 5.7, 14.2): what does
 * not add up and waits for a founder, when all of it was last compared, and the ledger as a file for the
 * accountant.
 */
export default async function ReconciliationPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireConsoleViewer();
  const query = await searchParams;
  const sql = webSql();
  const [{ items, total }, runs, readTo, dates] = await Promise.all([
    openQueueItems(sql, { limit: SHOWN, kinds: RECONCILED }),
    lastCheckRuns(sql),
    balanceReadTo(sql),
    readerDateContext(),
  ]);
  const moment = consoleMoment(dates);
  const now = new Date();
  return (
    <div className={styles.page}>
      <h1 className="t-h2">Reconciliation</h1>
      <p className={`t-body ${styles.muted}`}>
        Stripe, our orders and the ledger have to say the same of the same money. We compare them by
        ourselves, and whatever does not add up waits here and in the queue.
      </p>
      <LastLooks looks={lastLooks({ readTo, runs }, moment)} />
      <section className={styles.section} aria-labelledby="unmatched">
        <h2 className="t-h3" id="unmatched">
          What does not add up
        </h2>
        <UnmatchedList
          rows={items.map((item) => unmatchedRow(item, moment))}
          checked={runs.length > 0}
        />
        {total > items.length ? (
          <p className={`t-body-sm ${styles.muted}`}>
            These are the first {items.length} of {total}.{' '}
            <Link href="/console/queue">The queue</Link> has all of them.
          </p>
        ) : null}
      </section>
      <section className={styles.section} aria-labelledby="export">
        <h2 className="t-h3" id="export">
          For the accountant
        </h2>
        <p className={`t-body ${styles.muted}`}>
          What buyers paid and got back over some days, and who earned what of it, as a CSV file in
          US dollars. It names no buyer and no streamer.
        </p>
        <LedgerExport
          action={EXPORT_PATH}
          range={lastMonth(now)}
          today={dayOf(now)}
          problem={PROBLEMS.find((one) => one === oneParam(query.range)) ?? null}
          readTo={readTo ? moment(readTo) : null}
        />
      </section>
    </div>
  );
}
