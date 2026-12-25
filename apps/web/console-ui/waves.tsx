'use client';

import { Button, DataTable, Dialog, StatusChip, TextField, type Column } from '@sp/ui/components';
import { CircleCheck, CircleDashed, CirclePause, CircleSlash, Send } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useRef, useState, type FormEvent } from 'react';

import { consoleRequest } from './console-request';
import styles from './console.module.css';
import { ReasonDialog } from './reason-dialog';
import waves from './waves.module.css';

/** Posts a change; returns the server's error, or nothing when it is made. */
async function post(path: string, body: unknown) {
  const answer = await consoleRequest(path, body);
  return answer.ok ? undefined : answer;
}

export type WaveRowStatus = 'scheduled' | 'sending' | 'paused' | 'done' | 'unscheduled';

/** A wave as the table shows it, formatted on the server in the founder's time zone. */
export interface WaveRow {
  id: string;
  starts: string;
  /** Its start has passed. */
  started: boolean;
  /** Nothing of it has been queued or sent, so it can be unscheduled. */
  unschedulable: boolean;
  /** Its leads who had E1 and E2, and get E3 with the next news. */
  waitForNews: number;
  leads: number;
  e1Sent: number;
  e2Sent: number;
  /** "4 · 3.3%", or "0". */
  bounces: string;
  complaints: string;
  status: WaveRowStatus;
  /** Why it is paused or unscheduled, and by whom ("Paused itself: …" or "alex@…: …"). */
  note: string | null;
}

const STATUS = {
  scheduled: { label: 'Scheduled', tone: 'info', icon: CircleDashed },
  sending: { label: 'Sending', tone: 'success', icon: Send },
  paused: { label: 'Paused', tone: 'warning', icon: CirclePause },
  done: { label: 'Done', tone: 'info', icon: CircleCheck },
  unscheduled: { label: 'Unscheduled', tone: 'info', icon: CircleSlash },
} as const;

type WaveAction = 'pause' | 'resume' | 'unschedule';

const leadsCount = (n: number) => (n === 1 ? '1 lead' : `${n} leads`);

/** What each action does, restated in its confirm (design 7.2). */
function restatement(row: WaveRow, action: WaveAction, switchOn: boolean): string {
  if (action === 'pause') {
    if (row.status === 'done') {
      return `The ${leadsCount(row.waitForNews)} of the wave of ${row.starts} who had both emails get none about the next playtest or launch until it is resumed.`;
    }
    return row.started
      ? `The wave of ${row.starts} sends nothing more until it is resumed. Emails already sent stay sent.`
      : `The wave of ${row.starts} will not start until it is resumed.`;
  }
  if (action === 'unschedule') {
    return `The wave of ${row.starts} will not start. Its ${leadsCount(row.leads)} go back to waiting, and it stays here as unscheduled.`;
  }
  const when = !row.started
    ? `The wave of ${row.starts} starts as planned.`
    : row.e1Sent === 0
      ? `The wave of ${row.starts} starts from the next minute.`
      : `The wave of ${row.starts} sends again from the next minute.`;
  const off = switchOn ? '' : ' Nothing goes out until the Lead waves kill switch is back on.';
  return `${when} It pauses itself again only on a new bounce or complaint.${off}`;
}

const ACTION_TEXT = {
  pause: { title: 'Pause this wave?', confirm: 'Pause' },
  resume: { title: 'Resume this wave?', confirm: 'Resume' },
  unschedule: { title: 'Unschedule this wave?', confirm: 'Unschedule' },
} as const;

/** The actions a wave offers in its state. */
function actionsFor(row: WaveRow): WaveAction[] {
  const unschedule: WaveAction[] = row.unschedulable ? ['unschedule'] : [];
  switch (row.status) {
    case 'scheduled':
      return ['pause', ...unschedule];
    case 'sending':
      return ['pause'];
    case 'paused':
      return ['resume', ...unschedule];
    case 'done':
      return row.waitForNews > 0 ? ['pause'] : [];
    default:
      return [];
  }
}

/**
 * The waves (plan 11.2, P21), latest first: when each starts, its leads, what has gone, its
 * bounces and complaints, and its state; a running wave can be paused, a paused one resumed, and
 * one that has not started unscheduled, each with a reason for the audit log. One that is done can be
 * paused as well, while its leads may still get E3.
 */
export function WaveTable({ rows, switchOn }: { rows: readonly WaveRow[]; switchOn: boolean }) {
  const router = useRouter();
  const [acting, setActing] = useState<{ row: WaveRow; action: WaveAction } | null>(null);
  const columns: readonly Column<WaveRow>[] = [
    {
      key: 'starts',
      header: 'Starts',
      when: true,
      render: (row) => <span data-when="">{row.starts}</span>,
    },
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
      render: (row) => (
        <span className={waves.actions}>
          {actionsFor(row).map((action) => (
            <Button
              key={action}
              size="sm"
              variant="secondary"
              onClick={() => setActing({ row, action })}
            >
              {ACTION_TEXT[action].confirm}
            </Button>
          ))}
        </span>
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
        title={acting ? ACTION_TEXT[acting.action].title : ''}
        restatement={acting ? restatement(acting.row, acting.action, switchOn) : ''}
        confirmLabel={acting ? ACTION_TEXT[acting.action].confirm : ''}
        destructive={acting?.action === 'unschedule'}
        onConfirm={async (reason) => {
          if (!acting) return undefined;
          const problem = await post(`/console/api/waves/${acting.row.id}/${acting.action}`, {
            reason,
          });
          if (!problem) router.refresh();
          return problem?.message;
        }}
      />
    </>
  );
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** `datetime-local` value for a moment, in the browser's own time zone. */
function localInput(at: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** The first start at or after `from` a week or more from every wave (as `nextFreeWaveStart`). */
function nextFree(starts: readonly number[], from: number, everyDays: number): number {
  let at = from;
  for (;;) {
    const clash = starts.find((s) => Math.abs(s - at) < everyDays * DAY_MS);
    if (clash === undefined) return at;
    at = clash + everyDays * DAY_MS;
  }
}

/** Which field a server error is about. */
const FIELD_OF: Readonly<Record<string, 'startsAt' | 'size'>> = {
  in_past: 'startsAt',
  too_far: 'startsAt',
  too_soon: 'startsAt',
  size: 'size',
  none_waiting: 'size',
};

type Field = 'startsAt' | 'size' | 'reason';
type Errors = Partial<Record<Field | 'form', string>>;

/**
 * Schedules a wave (plan 11.2, P21): when it starts (offered at the first free start, a week from
 * every other wave), how many of the leads waiting longest it takes (100 to 300, or the last
 * few), and a reason. Each problem shows on its own field, and focus moves to the first.
 */
export function ScheduleWave({
  waiting,
  min,
  max,
  starts,
  everyDays,
  aheadDays,
}: {
  waiting: number;
  min: number;
  max: number;
  /** The starts of the waves that count for the spacing, ISO. */
  starts: readonly string[];
  everyDays: number;
  aheadDays: number;
}) {
  const router = useRouter();
  const form = useRef<HTMLFormElement>(null);
  const [open, setOpen] = useState(false);
  const [bounds, setBounds] = useState<{
    now: number;
    earliest: number | null;
    latest: number;
  } | null>(null);
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);

  const show = (next: Errors) => {
    setErrors(next);
    const first = (['startsAt', 'size', 'reason'] as const).find((field) => next[field]);
    if (first) {
      requestAnimationFrame(() =>
        form.current?.querySelector<HTMLInputElement>(`[name="${first}"]`)?.focus(),
      );
    }
  };

  const openDialog = () => {
    // Worked out when the dialog opens, so a page left open never offers a start in the past.
    const now = Date.now();
    const soonest = Math.ceil((now + 5 * MINUTE_MS) / MINUTE_MS) * MINUTE_MS;
    const earliest = nextFree(
      starts.map((s) => Date.parse(s)),
      soonest,
      everyDays,
    );
    const latest = now + aheadDays * DAY_MS;
    setBounds({ now, earliest: earliest <= latest ? earliest : null, latest });
    // Every week up to the limit is taken: say so on the field rather than offer a start the
    // server refuses.
    setErrors(
      earliest <= latest ? {} : { startsAt: `No week is free in the next ${aheadDays / 7} weeks.` },
    );
    setOpen(true);
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const start = String(data.get('startsAt') ?? '');
    const size = Number(data.get('size'));
    const reason = String(data.get('reason') ?? '').trim();
    const startsAt = new Date(start);
    const found: Errors = {};
    if (!start || Number.isNaN(startsAt.getTime())) found.startsAt = 'Pick when the wave starts.';
    if (!Number.isInteger(size) || size < min || size > max) {
      found.size = min === max ? `This wave takes the ${max} waiting.` : `Take ${min} to ${max}.`;
    }
    if (!reason) found.reason = 'Say why, for the audit log.';
    if (Object.keys(found).length > 0) return show(found);
    setBusy(true);
    setErrors({});
    const problem = await post('/console/api/waves', {
      startsAt: startsAt.toISOString(),
      size,
      reason,
    });
    setBusy(false);
    if (problem) return show({ [FIELD_OF[problem.code] ?? 'form']: problem.message });
    setOpen(false);
    router.refresh();
  };

  return (
    <>
      <Button
        variant="primary"
        onClick={openDialog}
        {...(waiting === 0 ? { disabledReason: 'No leads are waiting for a wave.' } : {})}
      >
        Schedule a wave
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (busy) return;
          setOpen(next);
          setErrors({});
        }}
        title="Schedule a wave"
        description={`E1 goes to each lead in it when it starts, and E2 four days later. It takes the leads waiting longest; ${waiting === 1 ? '1 is' : `${waiting} are`} waiting.`}
      >
        {bounds ? (
          <form
            key={bounds.earliest ?? bounds.now}
            ref={form}
            className={waves.form}
            onSubmit={submit}
            noValidate
          >
            <TextField
              label="Starts"
              name="startsAt"
              type="datetime-local"
              help={`In your time zone. Waves are a week apart, at most ${aheadDays / 7} weeks ahead.`}
              defaultValue={bounds.earliest === null ? '' : localInput(bounds.earliest)}
              min={localInput(bounds.now)}
              max={localInput(bounds.latest)}
              {...(errors.startsAt ? { error: errors.startsAt } : {})}
            />
            <TextField
              label="Leads"
              name="size"
              type="number"
              inputMode="numeric"
              help={min === max ? `The ${max} waiting.` : `${min} to ${max}.`}
              defaultValue={String(min)}
              min={min}
              max={max}
              {...(errors.size ? { error: errors.size } : {})}
            />
            <TextField
              label="Reason"
              name="reason"
              help="It goes in the audit log."
              maxLength={500}
              {...(errors.reason ? { error: errors.reason } : {})}
            />
            {errors.form ? (
              <p role="alert" className={`t-body-sm ${waves.formError}`}>
                {errors.form}
              </p>
            ) : null}
            <div className={waves.formButtons}>
              <Button type="submit" variant="primary" loading={busy}>
                Schedule
              </Button>
            </div>
          </form>
        ) : null}
      </Dialog>
    </>
  );
}
