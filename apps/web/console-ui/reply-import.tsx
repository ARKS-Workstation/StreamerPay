'use client';

import { Button, Checkbox, DataTable, Loader, type Column } from '@sp/ui/components';
import { useRouter } from 'next/navigation';
import { useId, useRef, useState } from 'react';

import styles from './console.module.css';
import { FileDrop } from './file-drop';
import imports from './lead-import.module.css';

/** The largest file it takes, as the server does (REPLY_FILE_LIMIT). */
const MAX_BYTES = 10_000_000;

interface FoundLink {
  at: number;
  leadId: string;
  email: string;
  url: string;
  byClaude: boolean;
  unsure: boolean;
}

interface Rest {
  at: number;
  email: string;
  reason: string;
}

/** What the file holds (the route's ReplyPreviewAnswer). */
interface Preview {
  unit: 'message' | 'line';
  tiles: { key: string; label: string; count: number }[];
  links: FoundLink[];
  linksTotal: number;
  stops: { at: number; leadId: string; email: string }[];
  stopsTotal: number;
  rest: Rest[];
  restTotal: number;
  unread: { count: number; why: 'no_key' | 'no_answer' | 'too_many' } | null;
}

const TRY_AGAIN = 'That didn’t work. Try again.';

async function post<T>(
  path: string,
  body: { file: File } | { json: unknown },
): Promise<{ ok: true; value: T } | { ok: false; message: string }> {
  try {
    const response = await fetch(path, {
      method: 'POST',
      headers: {
        'Content-Type': 'file' in body ? 'application/octet-stream' : 'application/json',
      },
      body: 'file' in body ? body.file : JSON.stringify(body.json),
      credentials: 'same-origin',
    });
    const json = (await response.json().catch(() => null)) as
      (T & { error?: { message?: string } }) | null;
    if (response.ok && json) return { ok: true, value: json };
    return { ok: false, message: json?.error?.message ?? TRY_AGAIN };
  } catch {
    // Offline, the connection dropped, or the file is no longer there to read.
    return { ok: false, message: TRY_AGAIN };
  }
}

const counted = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

/** "3 links and 1 request to stop", without what there is none of. */
const amounts = (links: number, stops: number) =>
  [
    ...(links > 0 ? [counted(links, 'link', 'links')] : []),
    ...(stops > 0 ? [counted(stops, 'request to stop', 'requests to stop')] : []),
  ].join(' and ');

const UNREAD = {
  no_key: 'Claude is not set up here, so only links were looked for.',
  no_answer: 'Claude stopped answering. Choose the file again later to have them read.',
  too_many: 'An upload has only so much time. The script leads:import-replies reads them all.',
} as const;

const REST_COLUMNS = (unit: Preview['unit']): readonly Column<Rest>[] => [
  {
    key: 'at',
    header: unit === 'message' ? 'Message' : 'Line',
    numeric: true,
    render: (row) => row.at,
  },
  { key: 'email', header: 'Email', render: (row) => row.email },
  { key: 'reason', header: 'Outcome', render: (row) => row.reason },
];

function Links({
  legend,
  help,
  links,
  ticked,
  onTick,
  disabled,
}: {
  legend: string;
  help?: string;
  links: readonly FoundLink[];
  ticked: ReadonlySet<string>;
  onTick: (leadId: string, on: boolean) => void;
  disabled: boolean;
}) {
  if (links.length === 0) return null;
  return (
    <fieldset className={imports.found} disabled={disabled}>
      <legend className="t-h4">{legend}</legend>
      {help ? <p className={`t-body-sm ${styles.muted}`}>{help}</p> : null}
      {links.map((link) => (
        <Checkbox
          key={link.leadId}
          label={link.email}
          checked={ticked.has(link.leadId)}
          onChange={(event) => onTick(link.leadId, event.target.checked)}
          note={
            <>
              <a href={link.url} target="_blank" rel="noopener noreferrer" className="sp-tap">
                {link.url.replace(/^https:\/\/(www\.)?/, '')}
              </a>
              {link.byClaude ? ', from a name in their words' : ''}
            </>
          }
        />
      ))}
    </fieldset>
  );
}

/**
 * The import of old replies to the form's automatic email (plan 11.1 step 4): drop the mailbox
 * export, see each lead's channel link and who asked us to stop, untick what is wrong, then
 * "Import 12 links". Links that Claude is not sure of start unticked. Nothing is written before
 * that button, and requests to stop are followed, not chosen.
 */
export function ReplyImport() {
  const router = useRouter();
  const restId = useId();
  const stopsId = useId();
  const statusLine = useRef<HTMLParagraphElement>(null);
  /** The latest request: an answer to any earlier one is dropped. */
  const latest = useRef(0);
  const [file, setFile] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [pending, setPending] = useState<'preview' | 'import' | null>(null);
  const [status, setStatus] = useState('');
  const [done, setDone] = useState(false);
  /** Counts the failures, so that the same message is announced again. */
  const [problem, setProblem] = useState<{ text: string; attempt: number } | null>(null);
  const failures = useRef(0);
  const fail = (text: string) => {
    failures.current += 1;
    setProblem({ text, attempt: failures.current });
    setStatus('');
  };

  const take = async (chosen: File) => {
    if (pending === 'import') return;
    const id = (latest.current += 1);
    setDone(false);
    setProblem(null);
    setPreview(null);
    if (chosen.size > MAX_BYTES) {
      setPending(null);
      setFile(null);
      fail(
        'That file is over 10 MB. Export only the replies, or use the script for a whole mailbox.',
      );
      return;
    }
    setFile(chosen.name);
    setPending('preview');
    setStatus(`Reading ${chosen.name}. This can take a minute.`);
    const result = await post<Preview>('/console/api/leads/replies', { file: chosen });
    if (id !== latest.current) return;
    setPending(null);
    if (!result.ok) {
      fail(result.message);
      return;
    }
    const found = result.value;
    setPreview(found);
    setTicked(new Set(found.links.filter(({ unsure }) => !unsure).map(({ leadId }) => leadId)));
    setStatus(
      `${chosen.name}: ${found.tiles.map((tile) => `${tile.count} ${tile.label.toLowerCase()}`).join(', ')}.`,
    );
  };

  const links = preview?.links.filter(({ leadId }) => ticked.has(leadId)) ?? [];
  const stops = preview?.stops ?? [];

  const commit = async () => {
    if (!file || !preview || pending) return;
    setPending('import');
    setProblem(null);
    const result = await post<{ linked: number; stopped: number }>(
      '/console/api/leads/replies/import',
      {
        json: {
          file,
          links: links.map(({ leadId, url }) => ({ leadId, url })),
          stops: stops.map(({ leadId }) => leadId),
        },
      },
    );
    setPending(null);
    if (!result.ok) {
      fail(result.message);
      return;
    }
    const { linked, stopped } = result.value;
    setStatus(
      linked + stopped > 0
        ? `Imported ${amounts(linked, stopped)} from ${file}.`
        : 'Nothing was left to import: these leads have a link or get no email by now.',
    );
    setDone(true);
    setFile(null);
    setPreview(null);
    // The button is gone; the line that says what was done takes the focus it had.
    statusLine.current?.focus();
    router.refresh();
  };

  const onTick = (leadId: string, on: boolean) => {
    setTicked((before) => {
      const next = new Set(before);
      if (on) next.add(leadId);
      else next.delete(leadId);
      return next;
    });
  };
  const importing = pending === 'import';
  const more = preview
    ? preview.linksTotal > preview.links.length || preview.stopsTotal > preview.stops.length
    : false;

  return (
    <div className={imports.import} aria-busy={pending ? 'true' : undefined}>
      <FileDrop
        label="The mailbox export"
        prompt="Drop the mailbox export here, or choose a file"
        hint="An .mbox file or a CSV, with only the replies if you can. Up to 10 MB."
        chosen={file}
        accept=".mbox,.csv,.txt,application/mbox,text/csv,text/plain"
        disabled={importing}
        onFile={(chosen) => void take(chosen)}
      />
      <p
        ref={statusLine}
        role="status"
        tabIndex={-1}
        className={
          done || pending === 'preview' ? `t-body-sm ${imports.status}` : 'sp-visually-hidden'
        }
      >
        {pending === 'preview' ? <Loader label="" /> : null}
        {status}
      </p>
      {problem ? (
        <p key={problem.attempt} role="alert" className={`t-body-sm ${imports.problem}`}>
          {problem.text}
        </p>
      ) : null}

      {preview ? (
        <>
          <ul className={imports.tiles} aria-label="What the replies hold">
            {preview.tiles.map((tile) => (
              <li key={tile.key} className={imports.tile} data-tile={tile.key}>
                <span className="t-label">{tile.label}</span>
                <span className="t-mono-lg">{tile.count}</span>
              </li>
            ))}
          </ul>
          {preview.unread ? (
            <p className={`t-body-sm ${styles.muted}`}>
              {counted(
                preview.unread.count,
                'reply without a link was',
                'replies without a link were',
              )}{' '}
              not read by Claude. {UNREAD[preview.unread.why]}
            </p>
          ) : null}
          <Links
            legend="Channel links"
            links={preview.links.filter(({ unsure }) => !unsure)}
            ticked={ticked}
            onTick={onTick}
            disabled={importing}
          />
          <Links
            legend="Not sure"
            help="Claude read a name that may not be their channel. Open it, and tick it if it is theirs."
            links={preview.links.filter(({ unsure }) => unsure)}
            ticked={ticked}
            onTick={onTick}
            disabled={importing}
          />
          {stops.length > 0 ? (
            <section aria-labelledby={stopsId} className={imports.found}>
              <h3 className="t-h4" id={stopsId}>
                Asked to stop
              </h3>
              <p className={`t-body-sm ${styles.muted}`}>
                They are unsubscribed with the import, and get no email from us.
              </p>
              <ul className={`t-body ${imports.stops}`}>
                {stops.map((stop) => (
                  <li key={stop.leadId}>{stop.email}</li>
                ))}
              </ul>
            </section>
          ) : null}
          {preview.rest.length > 0 ? (
            <section aria-labelledby={restId} className={imports.rows}>
              <h3 className="t-h4" id={restId}>
                Nothing to import
              </h3>
              <DataTable
                label="Replies of leads with nothing to import"
                columns={REST_COLUMNS(preview.unit)}
                rows={preview.rest}
                rowId={(row) => `${row.at}`}
                compact
              />
              {preview.restTotal > preview.rest.length ? (
                <p className={`t-body-sm ${styles.muted}`}>
                  Showing {preview.rest.length} of {preview.restTotal}.
                </p>
              ) : null}
            </section>
          ) : null}
          {more ? (
            <p className={`t-body-sm ${styles.muted}`}>
              The file holds more than one import takes. Import these, then choose it again.
            </p>
          ) : null}
          <div className={imports.commit}>
            <Button
              variant="primary"
              loading={importing}
              onClick={() => void commit()}
              {...(links.length + stops.length === 0
                ? { disabledReason: 'Nothing to import from this file.' }
                : {})}
            >
              {links.length + stops.length === 0
                ? 'Import links'
                : `Import ${amounts(links.length, stops.length)}`}
            </Button>
          </div>
        </>
      ) : null}
    </div>
  );
}
