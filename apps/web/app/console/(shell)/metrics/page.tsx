import { METRICS } from '@sp/config';
import {
  activationByMonth,
  conversionByMonth,
  engagementByWeek,
  postingByMonth,
  repeatByMonth,
} from '@sp/db';
import type { Metadata } from 'next';

import { MetricsPage } from '../../../../console-ui/metrics-pages';
import { requireConsoleViewer } from '../../../../lib/console-viewer';
import { webSql } from '../../../../lib/db';
import { monthStart, weekStart } from '../../../../lib/metrics';
import { readerDateContext } from '../../../../lib/reader';

export const metadata: Metadata = { title: 'Metrics · Console · StreamerPay' };

/** The funnel's five metrics (plan 11.8, 14.2, design 7.2), counted from what has happened. */
export default async function Metrics() {
  await requireConsoleViewer();
  const now = new Date();
  const sql = webSql();
  const span = { since: monthStart(now, METRICS.months - 1), now };
  const [weeks, activation, conversion, repeat, months, dates] = await Promise.all([
    engagementByWeek(sql, weekStart(now, METRICS.weeks - 1)),
    activationByMonth(sql, span),
    conversionByMonth(sql, span),
    repeatByMonth(sql, span),
    postingByMonth(sql, span.since),
    readerDateContext(),
  ]);
  return <MetricsPage {...{ weeks, activation, conversion, repeat, months, now, dates }} />;
}
