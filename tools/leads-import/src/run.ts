import { randomUUID } from 'node:crypto';

import { importLeads, previewLeadImport } from '@sp/db';
import {
  OUTCOME_TEXT,
  type DateOrder,
  type Keyring,
  type LeadColumn,
  type LeadDecision,
  type LeadOutcome,
  type MailDomain,
} from '@sp/domain';
import type postgres from 'postgres';

/**
 * The lead CSV import (plan 11.1, T28), as `pnpm leads:import` runs it: read and map the file,
 * check each row, look up each domain's mail once and what the database already holds, decide
 * every row, then report. With `commit`, the new leads are written with one `lead.imported`
 * event each; running the same file again changes nothing.
 */
export interface LeadImportOptions {
  /** The file's text and its name, for the report and the audit row. */
  text: string;
  file: string;
  mode: 'dry-run' | 'commit';
  overrides?: Partial<Record<LeadColumn, string>>;
  dateOrder?: DateOrder;
  sql: postgres.Sql;
  /** What the addresses of those who deleted their account are hashed with. */
  keys?: Keyring | null;
  checkDomain: (domain: string) => Promise<MailDomain>;
  /** Whether DNS answers at all; when it does not, every lead is kept unchecked, and said so. */
  dnsWorks?: () => Promise<boolean>;
  now?: Date;
}

export interface LeadImportResult {
  counts: Record<LeadOutcome, number>;
  decisions: LeadDecision[];
  /** Leads written: 0 on a dry run. */
  imported: number;
  report: string;
}

export async function runLeadImport(options: LeadImportOptions): Promise<LeadImportResult> {
  const check = Object.assign((domain: string) => options.checkDomain(domain), {
    ...(options.dnsWorks ? { dnsWorks: options.dnsWorks } : {}),
  });
  const { decisions, counts, dnsDown } = await previewLeadImport(
    options.sql,
    {
      text: options.text,
      ...(options.overrides ? { overrides: options.overrides } : {}),
      ...(options.dateOrder ? { dateOrder: options.dateOrder } : {}),
      keys: options.keys ?? null,
    },
    check,
  );
  let imported = 0;
  if (options.mode === 'commit') {
    imported = await importLeads(
      options.sql,
      decisions.flatMap((d) => (d.lead ? [d.lead] : [])),
      {
        id: randomUUID(),
        actor: 'system:leads-import',
        file: options.file,
        now: options.now ?? new Date(),
      },
    );
  }
  return {
    counts,
    decisions,
    imported,
    report: report(options, decisions, counts, imported, dnsDown),
  };
}

const ORDER: readonly LeadOutcome[] = [
  'new',
  'already_a_lead',
  'already_a_creator',
  'left',
  'suppressed',
  'duplicate_in_file',
  'bad_domain',
  'bad_syntax',
  'missing_email',
];

/** The plain-text report: counts per outcome, every rejected row with its reason, any notes. */
function report(
  options: LeadImportOptions,
  decisions: readonly LeadDecision[],
  counts: Record<LeadOutcome, number>,
  imported: number,
  dnsDown: boolean,
): string {
  const lines: string[] = [];
  lines.push(
    `Lead import: ${options.file} (${options.mode === 'commit' ? 'commit' : 'dry run, nothing written'})`,
  );
  if (dnsDown) {
    lines.push(
      'Mail checks could not run: DNS gave no answer here. New leads are kept, marked unchecked (mx_ok false).',
    );
  }
  lines.push(`Rows: ${decisions.length}`);
  const width = Math.max(...ORDER.map((o) => OUTCOME_TEXT[o].length));
  for (const outcome of ORDER) {
    lines.push(`  ${OUTCOME_TEXT[outcome].padEnd(width)}  ${String(counts[outcome]).padStart(5)}`);
  }
  const rejected = decisions.filter((d) => d.outcome !== 'new');
  if (rejected.length > 0) {
    lines.push('', 'Not imported:');
    for (const d of rejected) {
      lines.push(`  line ${d.line}: ${OUTCOME_TEXT[d.outcome]}${d.email ? `: ${d.email}` : ''}`);
    }
  }
  const noted = decisions.filter((d) => d.outcome === 'new' && d.warnings.length > 0);
  if (noted.length > 0) {
    lines.push('', 'Imported with a note:');
    for (const d of noted) lines.push(`  line ${d.line}: ${d.email}: ${d.warnings.join('; ')}`);
  }
  lines.push('');
  if (options.mode === 'commit') {
    lines.push(`Imported ${imported} new ${imported === 1 ? 'lead' : 'leads'}.`);
    if (imported < counts.new) {
      lines.push(`${counts.new - imported} became leads while this ran and were skipped.`);
    }
  } else {
    lines.push(
      counts.new > 0
        ? `Run again with --commit to import the ${counts.new} new ${counts.new === 1 ? 'lead' : 'leads'}.`
        : 'Nothing new to import.',
    );
  }
  return lines.join('\n');
}
