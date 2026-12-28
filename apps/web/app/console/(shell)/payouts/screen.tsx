import {
  createSwitchReader,
  firstPayoutsToCheck,
  payeesToCheck,
  payoutBatch,
  payoutBatches,
} from '@sp/db';
import { nextPayoutDay } from '@sp/domain';
import { Banner } from '@sp/ui/components';
import { formatDate, type DateContext } from '@sp/ui/format';
import Link from 'next/link';
import { notFound } from 'next/navigation';

import styles from '../../../../console-ui/console.module.css';
import {
  BatchActions,
  BatchFigures,
  BatchList,
  BatchSteps,
  FailedTable,
  FirstPayouts,
  NoPayouts,
  PayoutTable,
} from '../../../../console-ui/payouts';
import own from '../../../../console-ui/payouts.module.css';
import { SaidHere, SaidTogether } from '../../../../console-ui/said';
import { requireConsoleViewer } from '../../../../lib/console-viewer';
import { webSql } from '../../../../lib/db';
import {
  batchRow,
  batchView,
  firstPayoutRow,
  PAYOUTS_PATH,
  type BatchView,
} from '../../../../lib/payout-view';
import { readerDateContext } from '../../../../lib/reader';

/** Working days are counted in UTC, so they are shown as such. */
const utcDay = (at: Date, dates: DateContext) => formatDate(at, { ...dates, timeZone: 'UTC' });

function Batch({ batch, next }: { batch: BatchView; next: string }) {
  return (
    <section className={styles.section} aria-labelledby="batch">
      <h2 className="t-h3" id="batch">
        {batch.month}
      </h2>
      {batch.transfers === 0 ? (
        <NoPayouts title="Nobody to pay">
          Nobody’s cleared money can be paid this month. It stays theirs, and the batch of {next}{' '}
          looks at it again.
        </NoPayouts>
      ) : (
        <>
          <BatchSteps steps={batch.steps} />
          <BatchFigures figures={batch.figures} />
        </>
      )}
      <BatchActions batch={batch} />
      <SaidHere
        after={`${batch.status} ${batch.file.state} ${batch.rows.length} ${batch.open.transfers}`}
      />
      {batch.approvedBy ? (
        <p className={`t-body-sm ${styles.muted}`}>Approved by {batch.approvedBy}.</p>
      ) : null}
      {batch.rows.length > 0 ? <PayoutTable batch={batch} /> : null}
      {batch.failed.length > 0 ? (
        <>
          <h3 className={`t-h4 ${own.failed}`}>Failed transfers</h3>
          <FailedTable rows={batch.failed} />
        </>
      ) : null}
    </section>
  );
}

/**
 * The payout batches (plan 7.2, 14.2; design 7.2, 8.2): that of a month ('2027-02'), or the newest with
 * the first payouts that wait for a founder and the earlier months.
 */
export async function PayoutsScreen({ month = null }: { month?: string | null }) {
  await requireConsoleViewer();
  const sql = webSql();
  const now = new Date();
  const [batches, dates] = await Promise.all([payoutBatches(sql), readerDateContext()]);
  const shown = month ? batches.find(({ period }) => period === `${month}-01`) : batches[0];
  if (month && !shown) notFound();
  const next = utcDay(nextPayoutDay(now, batches[0]?.period), dates);
  const [batch, waiting, paused, unchecked] = await Promise.all([
    shown ? payoutBatch(sql, shown.id, now) : null,
    month ? [] : firstPayoutsToCheck(sql, now),
    createSwitchReader(sql).isPaused('payout_drafting'),
    payeesToCheck(sql),
  ]);
  const earlier = batches.filter(({ id }) => id !== shown?.id);
  return (
    <SaidTogether>
      <div className={styles.page}>
        {month ? (
          <p className="t-body-sm">
            <Link href={PAYOUTS_PATH}>Payouts</Link> / {month}
          </p>
        ) : null}
        <h1 className="t-h2">Payouts</h1>
        {month ? null : (
          <p className={`t-body ${styles.muted}`} data-next="">
            One batch a month, drafted on its first working day. You approve it, import its bank
            file into our bank, and mark the transfers paid. The next one is drafted on {next}.
          </p>
        )}
        {paused ? (
          <Banner
            inColumn
            level="warning"
            message="No batch is drafted while payout drafting is paused."
            link={{ href: '/console/switches', label: 'Kill switches' }}
            dismissible={false}
          />
        ) : null}
        {unchecked > 0 ? (
          <Banner
            inColumn
            level="info"
            message={
              unchecked === 1
                ? 'One payee isn’t in any batch until you have checked their name.'
                : `${unchecked} payees aren’t in any batch until you have checked their names.`
            }
            link={{ href: '/console/queue', label: 'Founder queue' }}
            dismissible={false}
          />
        ) : null}
        {batch ? (
          <Batch batch={batchView(batch, dates, now)} next={next} />
        ) : (
          <>
            <NoPayouts title="No batch yet">The first one is drafted on {next}.</NoPayouts>
            <SaidHere after={waiting.length} />
          </>
        )}
        {waiting.length > 0 ? (
          <section className={styles.section} aria-labelledby="first-payouts">
            <h2 className="t-h3" id="first-payouts">
              First payouts to check
            </h2>
            <p className={`t-body ${styles.muted}`}>
              A first payout needs 3 different buyers. These streamers have fewer, 90 days after
              their first sale cleared. Look at their sales: if they are real, let the payout go.
            </p>
            <FirstPayouts rows={waiting.map(firstPayoutRow)} />
          </section>
        ) : null}
        {!month && earlier.length > 0 ? (
          <section className={styles.section} aria-labelledby="earlier">
            <h2 className="t-h3" id="earlier">
              Earlier batches
            </h2>
            <BatchList rows={earlier.map(batchRow)} />
          </section>
        ) : null}
      </div>
    </SaidTogether>
  );
}
