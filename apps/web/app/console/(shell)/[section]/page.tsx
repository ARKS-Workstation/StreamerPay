import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import { PLANNED_SECTIONS } from '../../../../chrome/console-sections';
import styles from '../../../../console-ui/console.module.css';
import { PlannedSection } from '../../../../console-ui/planned-section';
import { requireConsoleViewer } from '../../../../lib/console-viewer';

interface Props {
  params: Promise<{ section: string }>;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const planned = PLANNED_SECTIONS[(await params).section];
  return { title: planned ? `${planned.label} · Console · StreamerPay` : 'Console · StreamerPay' };
}

/**
 * A sidebar section that is not built yet (plan 14.2): it says which task brings it and what it
 * will hold. A built section has its own route, which Next.js prefers to this one.
 */
export default async function PlannedSectionPage({ params }: Props) {
  await requireConsoleViewer();
  const planned = PLANNED_SECTIONS[(await params).section];
  if (!planned) notFound();
  return (
    <div className={styles.page} data-planned-section={planned.label}>
      <h1 className="t-h2">{planned.label}</h1>
      <PlannedSection arrives={planned.arrives} what={planned.what} />
    </div>
  );
}
