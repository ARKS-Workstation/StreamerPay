import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import { requireConsoleViewer } from '../../../../lib/console-viewer';

export const metadata: Metadata = { title: 'Console · StreamerPay' };

/** An address that no section of the console has: its own 404, with the sidebar around it. */
export default async function NoSuchSectionPage() {
  await requireConsoleViewer();
  notFound();
}
