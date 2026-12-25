'use client';

import { DataTable, type Column } from '@sp/ui/components';

import {
  CutOff,
  RevokePasskey,
  SignOutEverywhere,
  type CutOffOwner,
  type NamedPasskey,
} from './cut-off';
import { RecoveryLink } from './recovery-link';

/** A passkey row as the account page shows it: names and dates, never keys. */
export interface PasskeyRow {
  id: string;
  name: string;
  added: string;
  lastUsed: string;
}

/** An owner row: email, passkeys and whether it is the signed-in founder. */
export interface OwnerRow extends CutOffOwner {
  passkeys: readonly NamedPasskey[];
  added: string;
}

const passkeyColumns = (owner: CutOffOwner, last: boolean): readonly Column<PasskeyRow>[] => [
  { key: 'name', header: 'Name', render: (row) => row.name },
  { key: 'added', header: 'Added', when: true, render: (row) => row.added },
  { key: 'lastUsed', header: 'Last used', when: true, render: (row) => row.lastUsed },
  {
    key: 'revoke',
    header: 'Lost it?',
    // The server refuses it too: without a passkey nobody gets in again.
    render: (row) =>
      last ? 'Add another first' : <RevokePasskey owner={owner} passkeys={[row]} />,
  },
];

const OWNER_COLUMNS: readonly Column<OwnerRow>[] = [
  { key: 'email', header: 'Owner', render: (row) => (row.you ? `${row.email} (you)` : row.email) },
  {
    key: 'passkeys',
    header: 'Passkeys',
    numeric: true,
    render: (row) => String(row.passkeys.length),
  },
  { key: 'added', header: 'Added', when: true, render: (row) => row.added },
  {
    key: 'lost',
    header: 'If something is lost or stolen',
    render: (row) => (
      <CutOff>
        <SignOutEverywhere owner={row} />
        {row.you ? null : (
          <>
            <RevokePasskey owner={row} passkeys={row.passkeys} label="Revoke a passkey" />
            <RecoveryLink ownerId={row.userId} email={row.email} />
          </>
        )}
      </CutOff>
    ),
  },
];

/** The signed-in founder's passkeys (design 7.2 Data table, compact). */
export function PasskeyTable({ owner, rows }: { owner: CutOffOwner; rows: readonly PasskeyRow[] }) {
  return (
    <DataTable
      label="Your passkeys"
      columns={passkeyColumns(owner, rows.length < 2)}
      rows={rows}
      rowId={(row) => row.id}
      compact
      empty={{ title: 'No passkey yet.', body: 'Add one below to sign in next time.' }}
    />
  );
}

/** Every owner, with what to do once a device or a session of theirs is in the wrong hands (plan 3.9). */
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
