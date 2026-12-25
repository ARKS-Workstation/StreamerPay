import { METRICS } from '@sp/config';
import { engagementByWeek, postingByMonth } from '@sp/db';
import type { Metadata } from 'next';

import styles from '../../../../console-ui/console.module.css';
import { LeadEngagement, PostingStreamers } from '../../../../console-ui/metrics';
import { requireConsoleViewer } from '../../../../lib/console-viewer';
import { webSql } from '../../../../lib/db';
import { engagementView, monthStart, postingView, weekStart } from '../../../../lib/metrics';
import { readerDateContext } from '../../../../lib/reader';

export const metadata: Metadata = { title: 'Metrics · Console · StreamerPay' };

/** The funnel's metrics (plan 11.8, 14.2, design 7.2): 1 and 5, counted from what has happened. */
export default async function MetricsPage() {
  await requireConsoleViewer();
  const now = new Date();
  const [weeks, months, dates] = await Promise.all([
    engagementByWeek(webSql(), weekStart(now, METRICS.weeks - 1)),
    postingByMonth(webSql(), monthStart(now, METRICS.months - 1)),
    readerDateContext(),
  ]);
  return (
    <div className={styles.page}>
      <h1 className="t-h2">Metrics</h1>
      <p className={`t-body ${styles.muted}`}>
        Counted each time this page opens. Weeks begin on Monday and months on the 1st, in UTC. A
        rate is open until the last of its days is over.
      </p>
      <LeadEngagement {...engagementView(weeks, now, dates)} />
      <PostingStreamers {...postingView(months, now, dates)} />
    </div>
  );
}
