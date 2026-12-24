import { getQueueItem } from '@sp/db';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import { QueueView } from '../../../../../console-ui/queue-view';
import { requireConsoleViewer } from '../../../../../lib/console-viewer';
import { webSql } from '../../../../../lib/db';

export const metadata: Metadata = { title: 'Queue · Console · StreamerPay' };

/** One item of the queue, waiting or decided, beside the ones that wait (design 7.2). */
export default async function QueueItemPage({ params }: { params: Promise<{ id: string }> }) {
  const { founder } = await requireConsoleViewer();
  const item = await getQueueItem(webSql(), (await params).id);
  if (!item) notFound();
  return <QueueView founder={founder} item={item} />;
}
