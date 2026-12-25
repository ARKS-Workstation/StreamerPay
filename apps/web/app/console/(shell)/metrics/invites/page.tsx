import { METRICS } from '@sp/config';
import { referralFigures } from '@sp/db';
import type { Metadata } from 'next';

import { InvitesPage } from '../../../../../console-ui/metrics-pages';
import { requireConsoleViewer } from '../../../../../lib/console-viewer';
import { webSql } from '../../../../../lib/db';
import { monthStart } from '../../../../../lib/metrics';
import { readerDateContext } from '../../../../../lib/reader';

export const metadata: Metadata = { title: 'Invites · Console · StreamerPay' };

/** What came of the invite links (plan 11.8, 12). */
export default async function Invites() {
  await requireConsoleViewer();
  const now = new Date();
  const [figures, dates] = await Promise.all([
    referralFigures(webSql(), { since: monthStart(now, METRICS.months - 1), now }),
    readerDateContext(),
  ]);
  return <InvitesPage {...{ figures, now, dates }} />;
}
