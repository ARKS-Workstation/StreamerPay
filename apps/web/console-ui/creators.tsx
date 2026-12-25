'use client';

import type { CreatorStanding } from '@sp/db';
import { DataTable, StatusChip, type Column, type StatusTone } from '@sp/ui/components';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { ReactNode } from 'react';

import styles from './console.module.css';
import { STANDING_ICON } from './creator-icons';
import own from './creators.module.css';
import { Finder } from './finder';

/** A creator in the list, formatted on the server in the founder's time zone. */
export interface CreatorListRow {
  id: string;
  name: string;
  /** Their page's name. */
  handle: string;
  code: string;
  channels: string;
  tier: string;
  standing: CreatorStanding;
  standingLabel: string;
  standingTone: StatusTone;
  /** Cases about their account that are open. */
  openCases: number;
  joined: string;
}

const profile = (row: Pick<CreatorListRow, 'id'>) => `/console/creators/${row.id}`;

const COLUMNS: readonly Column<CreatorListRow>[] = [
  {
    key: 'name',
    header: 'Creator',
    render: (row) => (
      <span className={own.who}>
        <Link href={profile(row)} className="sp-tap">
          <bdi>{row.name}</bdi>
        </Link>{' '}
        <bdi className={styles.muted}>@{row.handle}</bdi>
      </span>
    ),
  },
  {
    key: 'code',
    header: 'Code',
    render: (row) => (row.code ? <span className="t-mono-sm">{row.code}</span> : '—'),
  },
  { key: 'channels', header: 'Channels', render: (row) => row.channels || '—' },
  { key: 'tier', header: 'Tier', render: (row) => row.tier },
  {
    key: 'status',
    header: 'Status',
    render: (row) => (
      <span className={own.status}>
        <StatusChip
          tone={row.standingTone}
          label={row.standingLabel}
          icon={STANDING_ICON[row.standing]}
        />
        {row.openCases > 0 ? (
          <span>{row.openCases === 1 ? '1 open case' : `${row.openCases} open cases`}</span>
        ) : null}
      </span>
    ),
  },
  {
    key: 'joined',
    header: 'Joined',
    when: true,
    render: (row) => <span data-when="">{row.joined}</span>,
  },
];

/** Creators with their tier and status (plan 14.2 Creators); each opens its own page. */
export function CreatorList({
  label = 'Creators',
  rows,
  filtered = false,
  older = false,
}: {
  label?: string;
  rows: readonly CreatorListRow[];
  filtered?: boolean;
  /** A page past the newest: an empty one is past the last of them. */
  older?: boolean;
}) {
  const router = useRouter();
  return (
    <DataTable
      label={label}
      columns={COLUMNS}
      rows={rows}
      rowId={(row) => row.id}
      compact
      onOpen={(row) => router.push(profile(row))}
      empty={
        older
          ? { title: 'Nobody joined before these.', body: 'These are all of them.' }
          : filtered
            ? { title: 'Nobody matches these filters.', body: 'Pick another one above.' }
            : { title: 'No creators yet.', body: 'Whoever signs up as a streamer shows up here.' }
      }
    />
  );
}

interface Found {
  creators: readonly CreatorListRow[];
  /** There are more than these. */
  more: boolean;
}

function inWords(typed: string, { creators, more }: Found): string {
  const count = creators.length;
  if (count === 0) return `No creator matches “${typed}”.`;
  if (more) return `More than ${count} creators match “${typed}”. Type more of it.`;
  return `${count === 1 ? '1 creator matches' : `${count} creators match`} “${typed}”.`;
}

/** Finds a creator by whatever a founder knows of them (plan 14.2 Creators). */
export const CreatorFinder = ({ children }: { children: ReactNode }) => (
  <Finder<Found>
    label="Find a creator"
    help="By a name, a page, a code, a channel or an email address."
    path="/console/api/creators/find"
    says={inWords}
    results={({ creators }) =>
      creators.length > 0 ? <CreatorList label="Creators found" rows={creators} /> : null
    }
    back="Show all creators"
  >
    {children}
  </Finder>
);
