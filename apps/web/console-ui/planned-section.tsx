'use client';

import { EmptyState } from '@sp/ui/components';
import { CalendarClock } from 'lucide-react';
import Link from 'next/link';

import type { PlannedSection as Planned } from '../chrome/console-sections';

/**
 * A §14.2 section that is not built yet says which task brings it, and what it will hold; a page
 * of it that is there already is a link away.
 */
export function PlannedSection({ arrives, what, ready }: Omit<Planned, 'label'>) {
  return (
    <EmptyState
      icon={CalendarClock}
      title={`Arrives in ${arrives}.`}
      {...(ready ? { action: <Link href={ready.href}>{ready.label}</Link> } : {})}
    >
      {what}
    </EmptyState>
  );
}
