'use client';

import { Button, DataTable, Loader, SelectField, StatusChip, type Column } from '@sp/ui/components';
import {
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CirclePause,
  CircleSlash,
  CircleX,
  MailCheck,
  Send,
  Upload,
  UserCheck,
  type LucideIcon,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useRef, useState, type ChangeEvent, type DragEvent } from 'react';

import styles from './console.module.css';
import imports from './lead-import.module.css';

/** The fields of a lead and how the console names them (plan 11.1). */
const FIELDS = [
  { key: 'email', label: 'Email', help: 'Required.' },
  { key: 'name', label: 'Name' },
  { key: 'formDate', label: 'Form date' },
  { key: 'channelUrl', label: 'Channel URL' },
  { key: 'notes', label: 'Notes', help: 'A channel link in it is kept as a hint.' },
] as const;
type Field = (typeof FIELDS)[number]['key'];

const DATE_ORDERS = [
  { value: 'iso', label: 'Year first (2026-11-08)' },
  { value: 'mdy', label: 'Month first (11/8/2026)' },
  { value: 'dmy', label: 'Day first (8/11/2026)' },
] as const;

/** The largest file it takes, as the server does (LEAD_FILE_LIMIT). */
const MAX_BYTES = 2_000_000;

interface PreviewRow {
  line: number;
  email: string;
  outcome: string;
  reason: string;
  notes: string[];
}

type Columns = Partial<Record<Field, string | null>>;
type DateOrder = (typeof DATE_ORDERS)[number]['value'];

/** What the preview found (the route's PreviewAnswer). */
interface Preview {
  header: string[];
  columns: Partial<Record<Field, string>>;
  tiles: { key: string; label: string; count: number }[];
  rows: PreviewRow[];
  rowsTotal: number;
  newLeads: number;
  digest: string;
  dnsDown: boolean;
  unchecked: number;
  mail: Record<string, string>;
}

type Answer<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      /** The HTTP status, or 0 when no answer came (offline, a dropped connection). */
      status: number;
      code: string;
      message: string;
      /** A column problem: the file's header and the columns read so far. */
      header?: string[];
      columns?: Partial<Record<Field, string>>;
    };

const TRY_AGAIN = 'That didn’t work. Try again.';

async function post<T>(path: string, body: unknown): Promise<Answer<T>> {
  try {
    const response = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'same-origin',
    });
    const json = (await response.json().catch(() => null)) as
      | (T & {
          error?: { code?: string; message?: string };
          header?: string[];
          columns?: Partial<Record<Field, string>>;
        })
      | null;
    if (response.ok && json) return { ok: true, value: json };
    return {
      ok: false,
      status: response.status,
      code: json?.error?.code ?? 'unknown',
      message: json?.error?.message ?? TRY_AGAIN,
      ...(json?.header ? { header: json.header } : {}),
      ...(json?.columns ? { columns: json.columns } : {}),
    };
  } catch {
    // Offline, or the connection dropped.
    return { ok: false, status: 0, code: 'network', message: TRY_AGAIN };
  }
}

const ROW_COLUMNS: readonly Column<PreviewRow>[] = [
  { key: 'line', header: 'Line', numeric: true, render: (row) => row.line },
  { key: 'email', header: 'Email', render: (row) => row.email || '—' },
  {
    key: 'outcome',
    header: 'Outcome',
    render: (row) =>
      row.outcome === 'new' ? (
        <StatusChip tone="success" label="Imported with a note" icon={CircleCheck} />
      ) : (
        <StatusChip tone="warning" label={row.reason} icon={CircleSlash} />
      ),
  },
  {
    key: 'notes',
    header: 'Notes',
    render: (row) => (row.notes.length > 0 ? row.notes.join('; ') : '—'),
  },
];

const leadsCount = (n: number) => (n === 1 ? '1 lead' : `${n} leads`);

/** Every field as the file is read: its column, or null where the file does not hold it. */
const allColumns = (found: Partial<Record<Field, string>>): Columns =>
  Object.fromEntries(FIELDS.map((f) => [f.key, found[f.key] ?? null])) as Columns;

/** The outcome in words, for screen readers: "4 new, 3 duplicate, …". */
const summary = (preview: Preview) =>
  preview.tiles.map((tile) => `${tile.count} ${tile.label.toLowerCase()}`).join(', ');

/**
 * The CSV import (plan 11.1, design 7.2): drop the form's CSV, check which column holds each
 * field, see every row's outcome in tiles and the rows not imported with their reason, then
 * "Import 212 leads". Nothing is written before that button; the import is audited and writes
 * exactly the leads shown (the route compares a digest). Only the latest request's answer is
 * shown, so a second file or a quick change of column never shows an older file's outcome.
 */
export function LeadImport() {
  const router = useRouter();
  const inputId = useId();
  const rowsId = useId();
  const chosenId = useId();
  const hintId = useId();
  const mappingProblemId = useId();
  const input = useRef<HTMLInputElement>(null);
  /** The latest request: an answer to any earlier one is dropped. */
  const latest = useRef(0);
  const [file, setFile] = useState<{ name: string; text: string } | null>(null);
  /** The file's header and how each field is read, kept through a column problem. */
  const [header, setHeader] = useState<string[] | null>(null);
  const [columns, setColumns] = useState<Columns>({});
  const [dateOrder, setDateOrder] = useState<DateOrder>('iso');
  const [preview, setPreview] = useState<Preview | null>(null);
  /** Mail answers so far for this file, so a new choice of column looks nothing up again. */
  const [mail, setMail] = useState<Record<string, string>>({});
  /**
   * What went wrong: with the file (said above), with its columns (said in the mapping), or with a
   * new check of a file already shown (the columns stay; Check again when trying again can help).
   */
  const [problem, setProblem] = useState<{
    text: string;
    kind: 'file' | 'columns' | 'recheck';
    retryable?: boolean;
    /** Counts failed checks, so the same message failing again is announced again. */
    attempt?: number;
  } | null>(null);
  const failures = useRef(0);
  const outcome = useRef<HTMLUListElement>(null);
  const mapping = useRef<HTMLFieldSetElement>(null);
  const recheckProblem = useRef<HTMLParagraphElement>(null);
  /**
   * Where focus goes once Check again's own answer is on the page, when that answer takes the
   * button away: the outcome, the column to choose, the file input, or the message. Only that
   * request sets it; any other check clears it.
   */
  const focusAfter = useRef<'outcome' | 'mapping' | 'file' | 'problem' | null>(null);
  /**
   * The columns as they were when a select took focus: arrowing through its options moves a
   * column to it only for as long as it is chosen, and the field that had it gets it back.
   */
  const base = useRef<{ field: Field; columns: Columns } | null>(null);
  const [status, setStatus] = useState('');
  const [done, setDone] = useState(false);
  const [pending, setPending] = useState<'preview' | 'import' | null>(null);
  const [dragging, setDragging] = useState(false);

  /**
   * Checks the file as chosen; true when it answered. `first`: a newly chosen file. `retry`: from
   * Check again, whose message and button stay until the answer, so focus stays on the button.
   */
  const read = async (
    next: { name: string; text: string },
    choice: { columns: Columns; dateOrder: DateOrder; mail: Record<string, string> },
    mode: 'first' | 'again' | 'retry' = 'again',
  ): Promise<boolean> => {
    const id = (latest.current += 1);
    setPending('preview');
    focusAfter.current = null;
    if (mode !== 'retry') setProblem(null);
    setDone(false);
    setStatus(`Checking ${next.name}…`);
    const result = await post<Preview>('/console/api/leads/preview', {
      text: next.text,
      file: next.name,
      columns: choice.columns,
      dateOrder: choice.dateOrder,
      mail: choice.mail,
    });
    if (id !== latest.current) return false;
    setPending(null);
    const retried = mode === 'retry';
    if (result.ok) {
      if (retried) focusAfter.current = 'outcome';
      setProblem(null);
      setHeader(result.value.header);
      setColumns(allColumns(result.value.columns));
      setMail(result.value.mail);
      setPreview(result.value);
      setStatus(`${next.name}: ${summary(result.value)}.`);
      return true;
    }
    setPreview(null);
    setStatus('');
    if (result.code === 'columns' && result.header) {
      // The file reads, but not with these columns: keep them on show to choose again.
      setHeader(result.header);
      setColumns(allColumns(result.columns ?? {}));
      if (retried) focusAfter.current = 'mapping';
      setProblem({ text: result.message, kind: 'columns' });
      return false;
    }
    if (mode === 'first' || result.code === 'unreadable_file') {
      if (retried) focusAfter.current = 'file';
      setHeader(null);
      failures.current += 1;
      setProblem({ text: result.message, kind: 'file', attempt: failures.current });
      return false;
    }
    // A new check of a file already read failed: its columns stay as chosen. Check again only
    // where trying again can help: no answer, the server's own trouble, or too many requests.
    const retryable = result.status === 0 || result.status === 429 || result.status >= 500;
    // Pressed again and still failing: the button stays (and keeps focus) only if retryable.
    if (retried && !retryable) focusAfter.current = 'problem';
    failures.current += 1;
    setProblem({ text: result.message, kind: 'recheck', retryable, attempt: failures.current });
    return false;
  };

  useEffect(() => {
    const target = focusAfter.current;
    if (!target) return;
    focusAfter.current = null;
    // Only focus that was lost with the button: if the founder moved on meanwhile, it stays.
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    if (target === 'outcome') outcome.current?.focus();
    else if (target === 'file') input.current?.focus();
    else if (target === 'problem') recheckProblem.current?.focus();
    else {
      // The select to fix: the one marked invalid, else the first.
      const select =
        mapping.current?.querySelector<HTMLSelectElement>('select[aria-invalid="true"]') ??
        mapping.current?.querySelector<HTMLSelectElement>('select');
      select?.focus();
    }
  }, [preview, problem, header]);

  const again = async () => {
    if (!file || pending) return;
    await read(file, { columns, dateOrder, mail }, 'retry');
  };

  const take = async (chosen: File | undefined) => {
    if (!chosen || pending === 'import') return;
    setDone(false);
    if (chosen.size > MAX_BYTES) {
      latest.current += 1;
      setPending(null);
      setFile(null);
      setHeader(null);
      setPreview(null);
      setStatus('');
      failures.current += 1;
      setProblem({
        text: 'That file is over 2 MB. Split it, and import each part.',
        kind: 'file',
        attempt: failures.current,
      });
      return;
    }
    let text: string;
    try {
      text = await chosen.text();
    } catch {
      failures.current += 1;
      setProblem({
        text: 'That file could not be read. Choose it again.',
        kind: 'file',
        attempt: failures.current,
      });
      return;
    }
    const next = { name: chosen.name, text };
    setFile(next);
    setHeader(null);
    setPreview(null);
    setColumns({});
    setDateOrder('iso');
    setMail({});
    await read(next, { columns: {}, dateOrder: 'iso', mail: {} }, 'first');
  };

  const choose = async (field: Field, chosen: string) => {
    if (!file || pending === 'import') return;
    // From the columns as they were when this select took focus (or as they are, if it never did).
    const from = base.current?.field === field ? base.current.columns : columns;
    const next: Columns = { ...from, [field]: chosen === '' ? null : chosen };
    // A column feeds one field: the field that had it gives it up.
    if (chosen !== '') {
      for (const f of FIELDS) if (f.key !== field && next[f.key] === chosen) next[f.key] = null;
    }
    setColumns(next);
    await read(file, { columns: next, dateOrder, mail });
  };

  const order = async (value: DateOrder) => {
    if (pending === 'import') return;
    setDateOrder(value);
    if (file) await read(file, { columns, dateOrder: value, mail });
  };

  const commit = async () => {
    if (!file || !preview || pending) return;
    const id = (latest.current += 1);
    setPending('import');
    setProblem(null);
    const result = await post<{ imported: number }>('/console/api/leads/import', {
      text: file.text,
      file: file.name,
      columns,
      dateOrder,
      mail,
      expectDigest: preview.digest,
    });
    if (id !== latest.current) return;
    setPending(null);
    if (!result.ok) {
      // The file's outcome changed under us: show it as it is now, then say why (unless that new
      // check failed too: then it says so, with Check again).
      if (result.code === 'changed') await read(file, { columns, dateOrder, mail });
      setProblem((now) => (now?.kind === 'recheck' ? now : { text: result.message, kind: 'file' }));
      return;
    }
    setStatus(`Imported ${leadsCount(result.value.imported)} from ${file.name}.`);
    setDone(true);
    setFile(null);
    setHeader(null);
    setPreview(null);
    setMail({});
    router.refresh();
  };

  const onDrop = (event: DragEvent<HTMLLabelElement>) => {
    event.preventDefault();
    setDragging(false);
    void take(event.dataTransfer.files[0]);
  };

  const importing = pending === 'import';
  /** The status line shows while the first check runs and once imported; else it only speaks. */
  const showStatus = done || (pending === 'preview' && !preview);
  const columnsProblem = problem?.kind === 'columns' ? problem.text : undefined;
  /** A missing email column is said on the Email select itself (and still announced). */
  const emailProblem = columnsProblem && !columns.email ? columnsProblem : undefined;
  const options = (field: Field) => [
    ...(field === 'email'
      ? columns.email
        ? []
        : [{ value: '', label: 'Choose a column' }]
      : [{ value: '', label: 'Not in the file' }]),
    // A header written twice is offered once.
    ...[...new Set(header ?? [])].filter((h) => h !== '').map((h) => ({ value: h, label: h })),
  ];

  return (
    <div className={imports.import} aria-busy={pending ? 'true' : undefined}>
      <label
        htmlFor={inputId}
        className={imports.dropzone}
        data-dragging={dragging || undefined}
        data-disabled={importing || undefined}
        onDragOver={(event) => {
          event.preventDefault();
          if (!importing) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
      >
        <Upload size={20} aria-hidden="true" />
        <span className="t-body" id={chosenId}>
          {file ? file.name : 'Drop the form’s CSV here, or choose a file'}
        </span>
        <span className={`t-body-sm ${styles.muted}`} id={hintId}>
          A header row, then one lead per row. Up to 2 MB.
        </span>
        <input
          ref={input}
          id={inputId}
          type="file"
          accept=".csv,text/csv"
          className={imports.fileInput}
          // One name whatever file is chosen; the file and the hint describe it.
          aria-label="The form’s CSV file"
          aria-describedby={`${chosenId} ${hintId}`}
          disabled={importing}
          onChange={(event: ChangeEvent<HTMLInputElement>) => {
            const chosen = event.target.files?.[0];
            // Cleared at once, so choosing the same file again (once fixed) reads it again.
            event.target.value = '';
            void take(chosen);
          }}
        />
      </label>

      {/* One live region, always there: what is being checked, the outcome, what was imported. */}
      <p
        role="status"
        className={showStatus ? `t-body-sm ${imports.status}` : 'sp-visually-hidden'}
        data-import-done={done ? '' : undefined}
      >
        {pending === 'preview' && !preview ? <Loader label="" /> : null}
        {status}
      </p>
      {problem?.kind === 'file' ? (
        // Keyed by attempt: the same problem a second time is announced again.
        <p key={problem.attempt} role="alert" className={`t-body-sm ${imports.problem}`}>
          {problem.text}
        </p>
      ) : null}

      {file && header ? (
        <fieldset
          ref={mapping}
          className={imports.mapping}
          // Only while importing: during a check the selects stay usable, and keep focus.
          disabled={importing}
          aria-describedby={columnsProblem && !emailProblem ? mappingProblemId : undefined}
        >
          <legend className="t-label">Which column holds each field</legend>
          {columnsProblem ? (
            // Always announced; shown here unless the Email select shows it as its error.
            <p
              id={mappingProblemId}
              role="alert"
              className={
                emailProblem ? 'sp-visually-hidden' : `t-body-sm ${imports.problem} ${imports.wide}`
              }
            >
              {columnsProblem}
            </p>
          ) : null}
          {FIELDS.map((field) => (
            <SelectField
              key={field.key}
              label={field.label}
              {...('help' in field ? { help: field.help } : {})}
              {...(field.key === 'email' && emailProblem ? { error: emailProblem } : {})}
              value={columns[field.key] ?? ''}
              onFocus={() => {
                base.current = { field: field.key, columns };
              }}
              onBlur={() => {
                base.current = null;
              }}
              onChange={(event) => void choose(field.key, event.target.value)}
              options={options(field.key)}
            />
          ))}
          <SelectField
            label="Dates in the file"
            value={dateOrder}
            onChange={(event) => void order(event.target.value as DateOrder)}
            options={DATE_ORDERS}
          />
        </fieldset>
      ) : null}
      {file && header && problem?.kind === 'recheck' ? (
        <div className={imports.retry}>
          <p
            key={problem.attempt}
            ref={recheckProblem}
            role="alert"
            tabIndex={-1}
            className={`t-body-sm ${imports.problem}`}
          >
            {problem.text}
          </p>
          {problem.retryable ? (
            <Button size="sm" loading={pending === 'preview'} onClick={() => void again()}>
              Check again
            </Button>
          ) : null}
        </div>
      ) : null}

      {preview && file ? (
        <>
          <ul
            ref={outcome}
            tabIndex={-1}
            className={imports.tiles}
            aria-label="Outcomes"
            data-stale={pending ? '' : undefined}
          >
            {preview.tiles.map((tile) => (
              <li key={tile.key} className={imports.tile} data-tile={tile.key}>
                <span className="t-label">{tile.label}</span>
                <span className="t-mono-lg">{tile.count}</span>
              </li>
            ))}
          </ul>
          {preview.dnsDown ? (
            <p className={`t-body-sm ${styles.muted}`}>
              The mail check could not run: new leads are kept, marked unchecked.
            </p>
          ) : preview.unchecked > 0 ? (
            <p className={`t-body-sm ${styles.muted}`}>
              The mail check ran out of time:{' '}
              {preview.unchecked === 1 ? '1 domain was' : `${preview.unchecked} domains were`} not
              checked, and their leads are kept, marked unchecked.
            </p>
          ) : null}

          {preview.rowsTotal > 0 ? (
            <section aria-labelledby={rowsId} className={imports.rows}>
              <h3 className="t-h4" id={rowsId}>
                Not imported, or imported with a note
              </h3>
              <DataTable
                label="Rows not imported, or imported with a note"
                columns={ROW_COLUMNS}
                rows={preview.rows}
                rowId={(row) => `${row.line}`}
                compact
              />
              {preview.rowsTotal > preview.rows.length ? (
                <p className={`t-body-sm ${styles.muted}`}>
                  Showing {preview.rows.length} of {preview.rowsTotal}.
                </p>
              ) : null}
            </section>
          ) : null}

          <div className={imports.commit}>
            <Button
              variant="primary"
              loading={importing}
              onClick={() => void commit()}
              {...(preview.newLeads === 0
                ? { disabledReason: 'No new leads in this file.' }
                : pending === 'preview'
                  ? { disabledReason: 'Checking the file again…' }
                  : {})}
            >
              {`Import ${leadsCount(preview.newLeads)}`}
            </Button>
          </div>
        </>
      ) : null}
    </div>
  );
}

/** A lead in the list, formatted on the server in the founder's time zone. */
export interface LeadListRow {
  id: string;
  email: string;
  name: string;
  formDate: string;
  status: string;
  statusLabel: string;
  statusTone: 'success' | 'warning' | 'danger' | 'info';
  wave: string;
  imported: string;
}

/** Each lead status's icon: a status is never told by colour alone. */
const STATUS_ICON: Readonly<Record<string, LucideIcon>> = {
  imported: CircleDashed,
  in_sequence: Send,
  engaged: MailCheck,
  signed_up: UserCheck,
  unsubscribed: CirclePause,
  bounced: CircleX,
  complained: CircleAlert,
  not_a_streamer: CircleSlash,
};

const LEAD_COLUMNS: readonly Column<LeadListRow>[] = [
  { key: 'email', header: 'Email', render: (row) => row.email },
  { key: 'name', header: 'Name', render: (row) => row.name || '—' },
  { key: 'formDate', header: 'Form date', when: true, render: (row) => row.formDate || '—' },
  {
    key: 'status',
    header: 'Status',
    render: (row) => (
      <StatusChip
        tone={row.statusTone}
        label={row.statusLabel}
        icon={STATUS_ICON[row.status] ?? CircleDashed}
      />
    ),
  },
  {
    key: 'wave',
    header: 'Wave',
    when: true,
    render: (row) => <span data-when="">{row.wave}</span>,
  },
  {
    key: 'imported',
    header: 'Imported',
    when: true,
    render: (row) => <span data-when="">{row.imported}</span>,
  },
];

/** The leads, newest first, with their status (plan 14.2 Leads). */
export function LeadList({
  rows,
  filtered,
  older,
}: {
  rows: readonly LeadListRow[];
  filtered: boolean;
  /** A page past the newest: an empty one is past the last lead. */
  older: boolean;
}) {
  return (
    <DataTable
      label="Leads"
      columns={LEAD_COLUMNS}
      rows={rows}
      rowId={(row) => row.id}
      compact
      empty={
        older
          ? { title: 'No older leads.', body: 'These are all of them.' }
          : filtered
            ? { title: 'No leads in this status.', body: 'Pick another status above.' }
            : { title: 'No leads yet.', body: 'Import the form’s CSV above.' }
      }
    />
  );
}
