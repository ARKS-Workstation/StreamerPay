'use client';

import { DataTable, StatusChip, type Column } from '@sp/ui/components';
import {
  CircleCheck,
  CircleSlash,
  CircleX,
  Landmark,
  Send,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';

import { DISPUTE_STANDING, type DisputeStanding } from '../chrome/dispute-copy';
import type { DisputeRow } from '../lib/disputes';
import own from './disputes.module.css';

/** Disputed payments (plan 6.7, 14.2): what became of each, and whether a founder has to do anything. */

const ICONS: Readonly<Record<DisputeStanding, LucideIcon>> = {
  yours: TriangleAlert,
  answering: Send,
  bank: Landmark,
  won: CircleCheck,
  lost: CircleX,
  settled: CircleCheck,
  silent: CircleSlash,
};

export function DisputeChip({ standing }: { standing: DisputeStanding }) {
  const { label, tone } = DISPUTE_STANDING[standing];
  return <StatusChip tone={tone} label={label} icon={ICONS[standing]} />;
}

const COLUMNS: readonly Column<DisputeRow>[] = [
  {
    key: 'opened',
    header: 'Opened',
    when: true,
    render: (row) => (
      <Link href={row.href} className="sp-tap" data-when="">
        {row.opened}
      </Link>
    ),
  },
  { key: 'game', header: 'Game', render: (row) => row.game },
  { key: 'amount', header: 'Disputed', numeric: true, render: (row) => row.amount },
  { key: 'reason', header: 'Why', words: true, render: (row) => row.reason },
  {
    key: 'standing',
    header: 'Status',
    render: (row) => (
      <span className={own.status}>
        <DisputeChip standing={row.standing} />
        {row.until ? <span data-when="">by {row.until}</span> : null}
      </span>
    ),
  },
  { key: 'answer', header: 'Our answer', words: true, render: (row) => row.answer },
];

export function DisputeList({
  rows,
  view,
  older = false,
}: {
  rows: readonly DisputeRow[];
  view: 'open' | 'decided';
  /** A page past the newest. */
  older?: boolean;
}) {
  const router = useRouter();
  return (
    <DataTable
      label={view === 'open' ? 'Open disputes' : 'Decided disputes'}
      columns={COLUMNS}
      rows={rows}
      rowId={(row) => row.id}
      compact
      onOpen={(row) => router.push(row.href)}
      empty={
        older
          ? { title: 'None before these.', body: 'These are all of them.' }
          : view === 'open'
            ? {
                title: 'No open disputes.',
                body: 'When a buyer goes to their bank, it shows up here.',
              }
            : {
                title: 'None decided yet.',
                body: 'A dispute comes here once the bank has decided.',
              }
      }
    />
  );
}
