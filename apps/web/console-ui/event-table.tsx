'use client';

import { DataTable, type Column } from '@sp/ui/components';

/** A stage of the funnel that somebody reached, in words, with its time as the founder reads it. */
export interface EventRow {
  id: string;
  event: string;
  at: string;
  source: string;
}

const COLUMNS: readonly Column<EventRow>[] = [
  { key: 'event', header: 'Event', words: true, render: (row) => row.event },
  { key: 'at', header: 'When', when: true, render: (row) => <span data-when="">{row.at}</span> },
  { key: 'source', header: 'How we know', render: (row) => row.source },
];

/** The funnel events of a person, the newest first (plan 11.7, 14.2). */
export function EventTable({ rows }: { rows: readonly EventRow[] }) {
  return (
    <DataTable
      label="Events"
      columns={COLUMNS}
      rows={rows}
      rowId={(row) => row.id}
      compact
      empty={{ title: 'No events yet.', body: 'Each stage that they reach shows up here.' }}
    />
  );
}
