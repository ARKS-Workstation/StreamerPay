'use client';

import { Button, DataTable, Dialog, StatusChip, TextField, type Column } from '@sp/ui/components';
import { CircleCheck, CircleDashed, CirclePause, Send } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';

import styles from './console.module.css';
import { ReasonDialog } from './reason-dialog';
import waves from './waves.module.css';

async function post(path: string, body: unknown): Promise<string | undefined> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'same-origin',
  });
  if (response.ok) return undefined;
  const json = (await response.json().catch(() => null)) as {
    error?: { message?: string };
  } | null;
  return json?.error?.message ?? 'That didn’t work. Try again.';
}

export type WaveRowStatus = 'scheduled' | 'sending' | 'paused' | 'done';

/** A wave as the table shows it, formatted on the server in the founder's time zone. */
export interface WaveRow {
  id: string;
  starts: string;
  leads: number;
  e1Sent: number;
  e2Sent: number;
  /** "4 · 3.3%", or "0". */
  bounces: string;
  complaints: string;
  status: WaveRowStatus;
  /** Why it is paused, and by whom ("Paused itself: …" or "Alex: …"). */
  note: string | null;
}

const STATUS = {
  scheduled: { label: 'Scheduled', tone: 'info', icon: CircleDashed },
  sending: { label: 'Sending', tone: 'success', icon: Send },
  paused: { label: 'Paused', tone: 'warning', icon: CirclePause },
  done: { label: 'Done', tone: 'info', icon: CircleCheck },
} as const;

/**
 * The waves (plan 11.2, P21), latest first: when each starts, its leads, what has gone, its
 * bounces and complaints, and its state; a running wave can be paused and a paused one resumed,
 * each with a reason for the audit log.
 */
export function WaveTable({ rows }: { rows: readonly WaveRow[] }) {
  const router = useRouter();
  const [acting, setActing] = useState<{ row: WaveRow; pause: boolean } | null>(null);
  const columns: readonly Column<WaveRow>[] = [
    { key: 'starts', header: 'Starts', render: (row) => <span data-when="">{row.starts}</span> },
    { key: 'leads', header: 'Leads', numeric: true, render: (row) => row.leads },
    { key: 'e1', header: 'E1 sent', numeric: true, render: (row) => row.e1Sent },
    { key: 'e2', header: 'E2 sent', numeric: true, render: (row) => row.e2Sent },
    { key: 'bounces', header: 'Bounces', numeric: true, render: (row) => row.bounces },
    { key: 'complaints', header: 'Complaints', numeric: true, render: (row) => row.complaints },
    {
      key: 'status',
      header: 'State',
      render: (row) => (
        <span className={waves.state}>
          <StatusChip
            tone={STATUS[row.status].tone}
            label={STATUS[row.status].label}
            icon={STATUS[row.status].icon}
          />
          {row.note ? <span className={`t-body-sm ${styles.muted}`}>{row.note}</span> : null}
        </span>
      ),
    },
    {
      key: 'action',
      header: 'Action',
      render: (row) =>
        row.status === 'paused' ? (
          <Button size="sm" variant="secondary" onClick={() => setActing({ row, pause: false })}>
            Resume
          </Button>
        ) : row.status === 'done' ? null : (
          <Button size="sm" variant="secondary" onClick={() => setActing({ row, pause: true })}>
            Pause
          </Button>
        ),
    },
  ];
  return (
    <>
      <DataTable
        label="Waves"
        columns={columns}
        rows={rows}
        rowId={(row) => row.id}
        empty={{
          title: 'No waves yet.',
          body: 'Schedule the first one when the leads are in and E1 and E2 are approved.',
        }}
      />
      <ReasonDialog
        open={acting !== null}
        onOpenChange={(open) => {
          if (!open) setActing(null);
        }}
        title={acting?.pause ? 'Pause this wave?' : 'Resume this wave?'}
        restatement={
          acting?.pause
            ? `The wave of ${acting.row.starts} sends nothing more until it is resumed. Emails already sent stay sent.`
            : `The wave of ${acting?.row.starts ?? ''} sends again from the next minute. It pauses itself again only on a new bounce or complaint.`
        }
        confirmLabel={acting?.pause ? 'Pause' : 'Resume'}
        onConfirm={async (reason) => {
          if (!acting) return undefined;
          const problem = await post(
            `/console/api/waves/${acting.row.id}/${acting.pause ? 'pause' : 'resume'}`,
            { reason },
          );
          if (!problem) router.refresh();
          return problem;
        }}
      />
    </>
  );
}

/** `datetime-local` value for a moment, in the browser's own time zone. */
function localInput(iso: string): string {
  const at = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/**
 * Schedules a wave (plan 11.2, P21): when it starts (from a week after the latest), how many of
 * the leads waiting longest it takes (100 to 300, or the last few), and a reason.
 */
export function ScheduleWave({
  waiting,
  min,
  max,
  earliest,
}: {
  waiting: number;
  min: number;
  max: number;
  /** The earliest start allowed now, ISO. */
  earliest: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const start = String(data.get('startsAt') ?? '');
    const size = Number(data.get('size'));
    const reason = String(data.get('reason') ?? '').trim();
    const startsAt = new Date(start);
    if (!start || Number.isNaN(startsAt.getTime())) return setError('Pick when the wave starts.');
    if (!Number.isInteger(size) || size < min || size > max) {
      return setError(
        min === max ? `This wave takes ${max} leads.` : `Take ${min} to ${max} leads.`,
      );
    }
    if (!reason) return setError('Say why, for the audit log.');
    setBusy(true);
    setError(null);
    const problem = await post('/console/api/waves', {
      startsAt: startsAt.toISOString(),
      size,
      reason,
    });
    setBusy(false);
    if (problem) return setError(problem);
    setOpen(false);
    router.refresh();
  };

  return (
    <>
      <Button
        variant="primary"
        onClick={() => setOpen(true)}
        {...(waiting === 0 ? { disabledReason: 'No leads are waiting for a wave.' } : {})}
      >
        Schedule a wave
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (busy) return;
          setOpen(next);
          setError(null);
        }}
        title="Schedule a wave"
        description={`E1 goes to each lead in it when it starts, and E2 four days later. It takes the leads waiting longest; ${waiting} are waiting.`}
      >
        <form className={waves.form} onSubmit={submit} noValidate>
          <TextField
            label="Starts"
            name="startsAt"
            type="datetime-local"
            help="In your time zone. Waves are a week apart."
            defaultValue={localInput(earliest)}
            min={localInput(earliest)}
          />
          <TextField
            label="Leads"
            name="size"
            type="number"
            inputMode="numeric"
            help={min === max ? `The ${max} leads waiting.` : `${min} to ${max}.`}
            defaultValue={String(min)}
            min={min}
            max={max}
          />
          <TextField
            label="Reason"
            name="reason"
            help="It goes in the audit log."
            maxLength={500}
            {...(error ? { error } : {})}
          />
          <div className={waves.formButtons}>
            <Button type="submit" variant="primary" loading={busy}>
              Schedule
            </Button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
