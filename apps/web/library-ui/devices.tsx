'use client';

import { Button, ConfirmDialog, DataTable, type Column } from '@sp/ui/components';
import { formatDate, type DateContext } from '@sp/ui/format';
import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';

import styles from './library.module.css';

/** A device as the page shows it. */
export interface DeviceRow {
  id: string;
  name: string;
  /** "Windows" or "macOS". */
  system: string;
  /** When it was last online, as a time. */
  lastSeen: string;
}

/** Where a device is removed, here and while activating another (`lib/activate.ts`). */
const REMOVE_PATH = '/activate/remove';

async function remove(id: string): Promise<boolean> {
  try {
    const response = await fetch(REMOVE_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device: id }),
      credentials: 'same-origin',
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * The devices that a game is on, and the way to take it off one (design 7.3 Manage devices, Buyer
 * Terms 10.4). What it has there ends with it: it has to be activated again.
 */
export function Devices({
  game,
  rows,
  dates,
}: {
  /** The game's name, which the table is about. */
  game: string;
  rows: readonly DeviceRow[];
  dates: DateContext;
}) {
  const router = useRouter();
  const said = useRef<HTMLParagraphElement>(null);
  const [done, setDone] = useState<{ text: string; failed: boolean } | null>(null);

  const takeOff = async ({ id, name }: DeviceRow) => {
    const removed = await remove(id);
    setDone(
      removed
        ? { text: `${name} is removed.`, failed: false }
        : { text: `${name} wasn’t removed. Check your connection, then try again.`, failed: true },
    );
    // Its button is gone, so the focus goes to the words about it.
    if (removed) said.current?.focus();
    router.refresh();
  };

  const columns: readonly Column<DeviceRow>[] = [
    {
      key: 'name',
      header: 'Device',
      // Its system stands under it, so that the table fits a phone.
      render: ({ name, system }) => (
        <>
          {name}
          <span className={`t-body-sm ${styles.system}`}>{system}</span>
        </>
      ),
    },
    {
      key: 'seen',
      header: 'Last online',
      when: true,
      render: ({ lastSeen }) => formatDate(new Date(lastSeen), dates),
    },
    {
      key: 'remove',
      header: 'Remove',
      render: (device) => (
        <ConfirmDialog
          trigger={
            <Button size="sm" aria-label={`Remove ${device.name}`}>
              Remove
            </Button>
          }
          title={`Remove ${device.name}?`}
          description="It will need to activate again. If it’s offline, the game can go on there for up to 30 days."
          confirmLabel="Remove"
          destructive
          onConfirm={() => takeOff(device)}
        />
      ),
    },
  ];

  return (
    <div className={styles.devices}>
      <p
        ref={said}
        tabIndex={-1}
        role="status"
        className={`t-body-sm ${styles.said} ${done?.failed ? styles.problem : ''}`}
      >
        {done?.text}
      </p>
      <DataTable
        label={`Devices with ${game}`}
        columns={columns}
        rows={rows}
        rowId={({ id }) => id}
        empty={{
          title: 'No device yet.',
          body: 'The first one shows up here once you activate the game on it.',
        }}
      />
    </div>
  );
}
