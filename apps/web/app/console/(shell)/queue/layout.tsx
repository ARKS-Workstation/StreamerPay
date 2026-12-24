import type { ReactNode } from 'react';

import { QueueFrame } from '../../../../console-ui/queue';

/** What the queue keeps while founders move from item to item. */
export default function QueueLayout({ children }: { children: ReactNode }) {
  return <QueueFrame>{children}</QueueFrame>;
}
