import { METRICS } from '@sp/config';
import { activationPace } from '@sp/db';
import type { Metadata } from 'next';

import { ActivationPage } from '../../../../../console-ui/metrics-pages';
import { requireConsoleViewer } from '../../../../../lib/console-viewer';
import { webSql } from '../../../../../lib/db';
import { monthStart } from '../../../../../lib/metrics';
import { readerDateContext } from '../../../../../lib/reader';

export const metadata: Metadata = { title: 'Days to activation · Console · StreamerPay' };

/** How long it takes streamers to become active (plan 11.8). */
export default async function DaysToActivation() {
  await requireConsoleViewer();
  const now = new Date();
  const [pace, dates] = await Promise.all([
    activationPace(webSql(), { since: monthStart(now, METRICS.months - 1), now }),
    readerDateContext(),
  ]);
  return <ActivationPage {...{ pace, now, dates }} />;
}
