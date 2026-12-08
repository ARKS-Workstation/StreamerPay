'use client';

import { DataTable, type Column } from '@sp/ui/components';

export interface SettingRow {
  key: string;
  id: string;
  term: string;
  value: string;
  source: string;
}

const COLUMNS: readonly Column<SettingRow>[] = [
  { key: 'id', header: 'Term', render: (row) => row.id },
  { key: 'term', header: 'What', render: (row) => row.term },
  { key: 'value', header: 'Value', numeric: true, render: (row) => row.value },
  {
    key: 'key',
    header: 'Config key',
    render: (row) => <code className="t-mono-sm">{row.key}</code>,
  },
  { key: 'source', header: 'Source', render: (row) => row.source },
];

/** The agreed terms, read-only (plan 2, 14.2): each value with its config key in `mono-sm`. */
export function SettingsTable({ rows }: { rows: readonly SettingRow[] }) {
  return (
    <DataTable
      label="Agreed terms"
      columns={COLUMNS}
      rows={rows}
      rowId={(row) => row.key}
      compact
    />
  );
}
