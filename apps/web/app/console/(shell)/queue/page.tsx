import type { Metadata } from 'next';

import { QueueView } from '../../../../console-ui/queue-view';
import { requireConsoleViewer } from '../../../../lib/console-viewer';

export const metadata: Metadata = { title: 'Queue · Console · StreamerPay' };

/** Everything that waits for a founder (plan 14.2, P36), and the first of it on a wide screen. */
export default async function QueuePage() {
  const { founder } = await requireConsoleViewer();
  return <QueueView founder={founder} />;
}
