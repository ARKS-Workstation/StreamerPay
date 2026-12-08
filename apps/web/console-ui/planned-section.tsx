'use client';

import { EmptyState } from '@sp/ui/components';
import { CalendarClock } from 'lucide-react';

/** A §14.2 section that is not built yet says which task brings it, and what it will hold. */
export function PlannedSection({ arrives, what }: { arrives: string; what: string }) {
  return (
    <EmptyState icon={CalendarClock} title={`Arrives in ${arrives}.`}>
      {what}
    </EmptyState>
  );
}
