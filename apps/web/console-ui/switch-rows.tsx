'use client';

import { StatusChip, Switch } from '@sp/ui/components';
import { CirclePause, CirclePlay } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

import styles from './console.module.css';
import { consolePost, ReasonDialog } from './reason-dialog';

export interface SwitchRow {
  name: string;
  label: string;
  running: string;
  pausing: string;
  isOn: boolean;
  /** When and by whom it last changed, already written out. */
  changed: string;
}

/**
 * The kill switches (plan 3.8, design 7.2 Kill switch row): name, one-line effect, a switch and
 * a state chip, Running or Paused. Flipping one opens a confirm that restates what changes and
 * needs a reason; the switch moves only once the change is saved.
 */
export function SwitchRows({ rows }: { rows: readonly SwitchRow[] }) {
  const router = useRouter();
  const [pending, setPending] = useState<SwitchRow | null>(null);
  return (
    <>
      <ul className={styles.switchList} aria-label="Kill switches">
        {rows.map((row) => (
          <li key={row.name} className={styles.switchRow} data-switch={row.name}>
            <Switch
              label={row.label}
              note={row.running}
              checked={row.isOn}
              onCheckedChange={() => setPending(row)}
            />
            <span className={styles.switchState}>
              {row.isOn ? (
                <StatusChip tone="success" label="Running" icon={CirclePlay} />
              ) : (
                <StatusChip tone="warning" label="Paused" icon={CirclePause} />
              )}
              <span className={`t-body-sm ${styles.muted}`} data-changed="">
                {row.changed}
              </span>
            </span>
          </li>
        ))}
      </ul>
      {pending ? (
        <ReasonDialog
          open
          onOpenChange={(open) => {
            if (!open) setPending(null);
          }}
          title={
            pending.isOn
              ? `Pause ${pending.label.toLowerCase()}?`
              : `Resume ${pending.label.toLowerCase()}?`
          }
          restatement={pending.isOn ? pending.pausing : pending.running}
          confirmLabel={pending.isOn ? 'Pause' : 'Resume'}
          destructive={pending.isOn}
          onConfirm={async (reason) => {
            const problem = await consolePost(
              `/console/api/switches/${encodeURIComponent(pending.name)}`,
              { on: !pending.isOn, reason },
            );
            if (!problem) router.refresh();
            return problem;
          }}
        />
      ) : null}
    </>
  );
}
