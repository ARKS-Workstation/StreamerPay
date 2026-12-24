import { randomUUID } from 'node:crypto';

import { importReplies, replyingLeads } from '@sp/db';
import {
  REPLY_OUTCOME_TEXT,
  type OldReply,
  type ReplyImportOutcome,
  type ReplyImportRow,
} from '@sp/domain';
import { previewReplyImport, type Claude } from '@sp/integrations';
import type postgres from 'postgres';

/**
 * The import of old replies (plan 11.1 step 4), as `pnpm leads:import-replies` runs it: read who
 * wrote what, find each lead's channel by a search first and with the model second, then report.
 * With `commit`, leads without a link get the ones that are sure, and whoever asked us to stop is
 * unsubscribed; running the same file again changes nothing. No message makes a lead.
 */
export interface ReplyImportOptions {
  replies: AsyncIterable<OldReply> | Iterable<OldReply>;
  /** The file's name, for the report and the audit row. */
  file: string;
  /** What a reply's place in the file is called. */
  unit: 'message' | 'line';
  mode: 'dry-run' | 'commit';
  sql: postgres.Sql;
  /** Null without a key: then only the search looks for links. */
  claude: Claude | null;
  now?: Date;
}

export interface ReplyImportResult {
  rows: ReplyImportRow[];
  counts: Record<ReplyImportOutcome, number>;
  /** What was written: nothing on a dry run. */
  done: { linked: number; stopped: number };
  report: string;
}

export async function runReplyImport(options: ReplyImportOptions): Promise<ReplyImportResult> {
  const { sql, claude, mode } = options;
  const leadOf = await replyingLeads(sql);
  const { rows, problem } = await previewReplyImport(options.replies, { leadOf, claude });
  const links = rows.flatMap(({ outcome, leadId, url, unsure }) =>
    outcome === 'link' && leadId && url && !unsure ? [{ leadId, url }] : [],
  );
  const stops = rows.flatMap(({ outcome, leadId }) =>
    outcome === 'stop' && leadId ? [leadId] : [],
  );
  const done =
    mode === 'commit'
      ? await importReplies(
          sql,
          { links, stops },
          {
            id: randomUUID(),
            actor: 'system:leads-import-replies',
            file: options.file,
            now: options.now ?? new Date(),
          },
        )
      : { linked: 0, stopped: 0 };
  const counts = Object.fromEntries(
    Object.keys(REPLY_OUTCOME_TEXT).map((outcome) => [outcome, 0]),
  ) as Record<ReplyImportOutcome, number>;
  for (const { outcome } of rows) counts[outcome] += 1;
  return {
    rows,
    counts,
    done,
    report: report(options, rows, counts, {
      links: links.length,
      stops: stops.length,
      problem,
      done,
    }),
  };
}

const counted = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The plain-text report: counts per outcome, every link and stop, and what nobody read. */
function report(
  { file, unit, mode, claude }: ReplyImportOptions,
  rows: readonly ReplyImportRow[],
  counts: Record<ReplyImportOutcome, number>,
  {
    links,
    stops,
    problem,
    done,
  }: {
    links: number;
    stops: number;
    problem: string | null;
    done: ReplyImportResult['done'];
  },
): string {
  const lines = [
    `Old replies: ${file} (${mode === 'commit' ? 'commit' : 'dry run, nothing written'})`,
    `Messages: ${rows.length}`,
  ];
  const width = Math.max(...Object.values(REPLY_OUTCOME_TEXT).map((text) => text.length));
  for (const [outcome, text] of Object.entries(REPLY_OUTCOME_TEXT)) {
    const count = counts[outcome as ReplyImportOutcome];
    lines.push(`  ${text.padEnd(width)}  ${String(count).padStart(5)}`);
  }
  const list = (
    title: string,
    of: (row: ReplyImportRow) => boolean,
    say: (row: ReplyImportRow) => string = () => '',
  ) => {
    const listed = rows.filter(of);
    if (listed.length === 0) return;
    lines.push('', title);
    for (const row of listed) lines.push(`  ${unit} ${row.at}: ${row.email ?? ''}${say(row)}`);
  };
  const link = ({ url = '', by }: ReplyImportRow) =>
    `: ${url}${by === 'model' ? ' (Claude read the name)' : ''}`;
  list('Channel links:', ({ outcome, unsure }) => outcome === 'link' && !unsure, link);
  list(
    'Claude is not sure of these, so they are not imported. The console lets you say yes to one:',
    ({ outcome, unsure }) => outcome === 'link' && unsure === true,
    link,
  );
  list('They asked us to stop writing:', ({ outcome }) => outcome === 'stop');
  if (counts.unread > 0) {
    list('No link found, and not read by Claude:', ({ outcome }) => outcome === 'unread');
    if (problem) lines.push(`  ${problem}.`);
    else if (!claude) lines.push('  ANTHROPIC_API_KEY is not set.');
  }

  const both = (a: number, b: number) =>
    [
      ...(a > 0 ? [counted(a, 'channel link')] : []),
      ...(b > 0 ? [counted(b, 'request to stop', 'requests to stop')] : []),
    ].join(' and ');
  lines.push('');
  if (mode === 'commit') {
    lines.push(
      done.linked + done.stopped > 0
        ? `Imported ${both(done.linked, done.stopped)}.`
        : 'Nothing was imported.',
    );
  } else {
    lines.push(
      links + stops > 0
        ? `Run again with --commit to import ${both(links, stops)}.`
        : 'Nothing to import.',
    );
  }
  return lines.join('\n');
}
