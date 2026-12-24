'use client';

import { DataTable, type Column } from '@sp/ui/components';

import { RecoveryLink } from './recovery-link';

/** A passkey row as the account page shows it: names and dates, never keys. */
export interface PasskeyRow {
  id: string;
  name: string;
  added: string;
  lastUsed: string;
}

/** An owner row: email, passkeys and whether it is the signed-in founder. */
export interface OwnerRow {
  userId: string;
  email: string;
  passkeys: number;
  added: string;
  you: boolean;
}

const PASSKEY_COLUMNS: readonly Column<PasskeyRow>[] = [
  { key: 'name', header: 'Name', render: (row) => row.name },
  { key: 'added', header: 'Added', when: true, render: (row) => row.added },
  { key: 'lastUsed', header: 'Last used', when: true, render: (row) => row.lastUsed },
];

const OWNER_COLUMNS: readonly Column<OwnerRow>[] = [
  { key: 'email', header: 'Owner', render: (row) => (row.you ? `${row.email} (you)` : row.email) },
  { key: 'passkeys', header: 'Passkeys', numeric: true, render: (row) => String(row.passkeys) },
  { key: 'added', header: 'Added', when: true, render: (row) => row.added },
  {
    key: 'recovery',
    header: 'Recovery',
    render: (row) => (row.you ? null : <RecoveryLink ownerId={row.userId} email={row.email} />),
  },
];

/** The signed-in founder's passkeys (design 7.2 Data table, compact). */
export function PasskeyTable({ rows }: { rows: readonly PasskeyRow[] }) {
  return (
    <DataTable
      label="Your passkeys"
      columns={PASSKEY_COLUMNS}
      rows={rows}
      rowId={(row) => row.id}
      compact
      empty={{ title: 'No passkey yet.', body: 'Add one below to sign in next time.' }}
    />
  );
}

/** Every owner, with a recovery link for the others (plan 3.9). */
export function OwnerTable({ rows }: { rows: readonly OwnerRow[] }) {
  return (
    <DataTable
      label="Owners"
      columns={OWNER_COLUMNS}
      rows={rows}
      rowId={(row) => row.userId}
      compact
    />
  );
}
