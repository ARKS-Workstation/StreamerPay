'use client';

import { Button, DataTable, SelectField, StatusChip, type Column } from '@sp/ui/components';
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
import { useId, useRef, useState, type ChangeEvent, type DragEvent } from 'react';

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

interface Preview {
  header: string[];
  columns: Partial<Record<Field, string>>;
  tiles: { key: string; label: string; count: number }[];
  rows: PreviewRow[];
  rowsTotal: number;
  newLeads: number;
  dnsDown: boolean;
}

async function post<T>(
  path: string,
  body: unknown,
): Promise<{ ok: true; value: T } | { ok: false; code: string; message: string }> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'same-origin',
  });
  const json = (await response.json().catch(() => null)) as
    (T & { error?: { code?: string; message?: string } }) | null;
  if (response.ok && json) return { ok: true, value: json };
  return {
    ok: false,
    code: json?.error?.code ?? 'unknown',
    message: json?.error?.message ?? 'That didn’t work. Try again.',
  };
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

/**
 * The CSV import (plan 11.1, design 7.2): drop the form's CSV, check which column holds each
 * field, see every row's outcome in tiles and the rows not imported with their reason, then
 * "Import 212 leads". Nothing is written before that button; the import is audited.
 */
export function LeadImport() {
  const router = useRouter();
  const inputId = useId();
  const rowsId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<{ name: string; text: string } | null>(null);
  const [columns, setColumns] = useState<Partial<Record<Field, string | null>>>({});
  const [dateOrder, setDateOrder] = useState<'iso' | 'mdy' | 'dmy'>('iso');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);

  const read = async (
    next: { name: string; text: string },
    choice: { columns: Partial<Record<Field, string | null>>; dateOrder: typeof dateOrder },
  ) => {
    setBusy(true);
    setProblem(null);
    const result = await post<Preview>('/console/api/leads/preview', {
      text: next.text,
      file: next.name,
      columns: choice.columns,
      dateOrder: choice.dateOrder,
    });
    setBusy(false);
    if (!result.ok) {
      setPreview(null);
      setProblem(result.message);
      return;
    }
    setPreview(result.value);
  };

  const take = async (chosen: File | undefined) => {
    if (!chosen) return;
    setDone(null);
    if (chosen.size > MAX_BYTES) {
      setFile(null);
      setPreview(null);
      setProblem('That file is over 2 MB. Split it, and import each part.');
      return;
    }
    const next = { name: chosen.name, text: await chosen.text() };
    setFile(next);
    setColumns({});
    setDateOrder('iso');
    await read(next, { columns: {}, dateOrder: 'iso' });
  };

  const choose = async (field: Field, header: string) => {
    if (!file || !preview) return;
    // Every field as it is read now, with this one changed: the file holds it, or not.
    const all: Partial<Record<Field, string | null>> = {};
    for (const f of FIELDS) all[f.key] = preview.columns[f.key] ?? null;
    all[field] = header === '' ? null : header;
    setColumns(all);
    await read(file, { columns: all, dateOrder });
  };

  const order = async (value: typeof dateOrder) => {
    setDateOrder(value);
    if (file) await read(file, { columns, dateOrder: value });
  };

  const commit = async () => {
    if (!file || !preview) return;
    setBusy(true);
    setProblem(null);
    const result = await post<{ imported: number }>('/console/api/leads/import', {
      text: file.text,
      file: file.name,
      columns,
      dateOrder,
      expectNew: preview.newLeads,
    });
    setBusy(false);
    if (!result.ok) {
      // The file's outcome changed under us: show it as it is now, then say why.
      if (result.code === 'changed') await read(file, { columns, dateOrder });
      setProblem(result.message);
      return;
    }
    setDone(`Imported ${leadsCount(result.value.imported)} from ${file.name}.`);
    setFile(null);
    setPreview(null);
    if (input.current) input.current.value = '';
    router.refresh();
  };

  const onDrop = (event: DragEvent<HTMLLabelElement>) => {
    event.preventDefault();
    setDragging(false);
    void take(event.dataTransfer.files[0]);
  };

  return (
    <div className={imports.import}>
      <label
        htmlFor={inputId}
        className={imports.dropzone}
        data-dragging={dragging || undefined}
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
      >
        <Upload size={20} aria-hidden="true" />
        <span className="t-body">
          {file ? file.name : 'Drop the form’s CSV here, or choose a file'}
        </span>
        <span className={`t-body-sm ${styles.muted}`}>
          A header row, then one lead per row. Up to 2 MB.
        </span>
        <input
          ref={input}
          id={inputId}
          type="file"
          accept=".csv,text/csv"
          className={imports.fileInput}
          onChange={(event: ChangeEvent<HTMLInputElement>) => void take(event.target.files?.[0])}
        />
      </label>

      {problem ? (
        <p role="alert" className={`t-body-sm ${imports.problem}`}>
          {problem}
        </p>
      ) : null}
      {done ? (
        <p role="status" className="t-body-sm" data-import-done="">
          {done}
        </p>
      ) : null}

      {preview && file ? (
        <>
          <fieldset className={imports.mapping} disabled={busy}>
            <legend className="t-label">Which column holds each field</legend>
            {FIELDS.map((field) => (
              <SelectField
                key={field.key}
                label={field.label}
                {...('help' in field ? { help: field.help } : {})}
                value={preview.columns[field.key] ?? ''}
                onChange={(event) => void choose(field.key, event.target.value)}
                options={[
                  ...(field.key === 'email' ? [] : [{ value: '', label: 'Not in the file' }]),
                  ...preview.header.map((h) => ({ value: h, label: h })),
                ]}
              />
            ))}
            <SelectField
              label="Dates in the file"
              value={dateOrder}
              onChange={(event) => void order(event.target.value as typeof dateOrder)}
              options={DATE_ORDERS}
            />
          </fieldset>

          <ul className={imports.tiles} aria-label="Outcomes">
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
              loading={busy}
              onClick={() => void commit()}
              {...(preview.newLeads === 0 ? { disabledReason: 'No new leads in this file.' } : {})}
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
  { key: 'formDate', header: 'Form date', render: (row) => row.formDate || '—' },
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
  { key: 'wave', header: 'Wave', render: (row) => <span data-when="">{row.wave}</span> },
  {
    key: 'imported',
    header: 'Imported',
    render: (row) => <span data-when="">{row.imported}</span>,
  },
];

/** The leads, newest first, with their status (plan 14.2 Leads). */
export function LeadList({ rows, filtered }: { rows: readonly LeadListRow[]; filtered: boolean }) {
  return (
    <DataTable
      label="Leads"
      columns={LEAD_COLUMNS}
      rows={rows}
      rowId={(row) => row.id}
      compact
      empty={
        filtered
          ? { title: 'No leads in this status.', body: 'Pick another status above.' }
          : { title: 'No leads yet.', body: 'Import the form’s CSV above.' }
      }
    />
  );
}
