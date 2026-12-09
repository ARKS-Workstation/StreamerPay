import {
  addressesToLookUp,
  isUuid,
  LeadImportError,
  countOutcomes,
  decideLeads,
  domainsToCheck,
  LEAD_COLUMNS,
  readLeadFile,
  type CheckedLead,
  type DateOrder,
  type KnownAddresses,
  type LeadColumn,
  type LeadDecision,
  type LeadOutcome,
  type MailDomain,
} from '@sp/domain';
import type postgres from 'postgres';

import { writeAudit } from './audit';
import { LEAD_STATUSES } from './schema/messages';

/**
 * Leads from the CSV import (plan 11.1, T28): what the database already knows about a set of
 * addresses, and the import itself.
 */

/** Which of these normalized addresses are already a lead, a creator's account or suppressed. */
export async function knownAddresses(
  sql: postgres.Sql,
  normalized: readonly string[],
): Promise<KnownAddresses> {
  if (normalized.length === 0) {
    return { leads: new Set(), creators: new Set(), suppressed: new Set() };
  }
  const list = [...normalized];
  const [leads, creators, suppressed] = await Promise.all([
    sql<{ email_normalized: string }[]>`
      SELECT email_normalized FROM leads WHERE email_normalized = ANY(${list}::text[])
    `,
    sql<{ email_normalized: string }[]>`
      SELECT u.email_normalized FROM users u JOIN creators c ON c.user_id = u.id
      WHERE u.email_normalized = ANY(${list}::text[])
    `,
    sql<{ email_normalized: string }[]>`
      SELECT email_normalized FROM suppressions WHERE email_normalized = ANY(${list}::text[])
    `,
  ]);
  const set = (rows: { email_normalized: string }[]) =>
    new Set(rows.map((r) => r.email_normalized));
  return { leads: set(leads), creators: set(creators), suppressed: set(suppressed) };
}

/** A lead to store: its checked row and whether its domain's mail check passed. */
export type NewLead = Pick<
  CheckedLead,
  'email' | 'emailNormalized' | 'name' | 'formDate' | 'channelUrlHint'
> & { mxOk: boolean };

/**
 * Stores the leads of one import batch in one transaction, each with one `lead.imported` funnel
 * event (plan 11.1, 11.7), and the batch in the audit log. An address that became a lead in the
 * meantime is skipped, so running the same file again changes nothing. Returns how many rows
 * were written.
 */
export async function importLeads(
  sql: postgres.Sql,
  leads: readonly NewLead[],
  batch: { id: string; actor: string; file: string; now: Date },
): Promise<number> {
  if (leads.length === 0) return 0;
  return sql.begin(async (tx) => {
    let inserted: { id: string }[] = [];
    for (let at = 0; at < leads.length; at += 500) {
      const chunk = leads.slice(at, at + 500).map((lead) => ({
        email: lead.email,
        email_normalized: lead.emailNormalized,
        name: lead.name,
        form_date: lead.formDate,
        import_batch_id: batch.id,
        channel_url_hint: lead.channelUrlHint,
        mx_ok: lead.mxOk,
        created_at: batch.now,
      }));
      const rows = await tx<{ id: string }[]>`
        INSERT INTO leads ${tx(chunk)}
        ON CONFLICT DO NOTHING
        RETURNING id
      `;
      inserted = inserted.concat(rows);
    }
    if (inserted.length === 0) return 0;
    const events = inserted.map((row) => ({
      subject_id: row.id,
      event: 'lead.imported',
      occurred_at: batch.now,
      source: 'csv_import',
    }));
    for (let at = 0; at < events.length; at += 500) {
      await tx`INSERT INTO funnel_events ${tx(events.slice(at, at + 500))}`;
    }
    await writeAudit(
      tx,
      {
        actor: batch.actor,
        action: 'lead.import',
        entity: `lead_import:${batch.id}`,
        after: { file: batch.file, imported: inserted.length },
      },
      batch.now,
    );
    return inserted.length;
  });
}

/** What an import would do with a file, before anything is written (plan 11.1, design 7.2). */
export interface LeadImportPreview {
  /** The file's header, for choosing which column holds each field. */
  header: string[];
  /** The header each field is read from (absent: the file does not hold it). */
  mapping: Partial<Record<LeadColumn, string>>;
  decisions: LeadDecision[];
  counts: Record<LeadOutcome, number>;
  /** The mail check could not run (DNS gave no answer): new leads are kept unchecked. */
  dnsDown: boolean;
  /**
   * Each domain's settled mail answer (`ok` or `no_mail`), given or looked up, so the import
   * decides as the preview did. A lookup that failed or was skipped is left out: the next preview
   * asks again, and the commit, which looks nothing up, counts it unchecked just the same.
   */
  mail: Record<string, MailDomain>;
  /** Domains left unchecked because the check ran out of its budget: their leads are kept. */
  unchecked: number;
}

/** How a domain's mail is checked (`createMailDomainChecker` in @sp/integrations). */
export interface MailCheck {
  (domain: string): Promise<MailDomain>;
  dnsWorks?: () => Promise<boolean>;
}

/** How much mail checking one file may take: at most `domains` domains, until `ms` have passed. */
export interface MailBudget {
  domains: number;
  ms: number;
}

/**
 * Runs `check` on each domain once, `limit` at a time, so a big file stays polite. Answers in
 * `given` are used as they are; past the budget a domain is not checked (`unknown`: kept).
 */
async function mailOf(
  domains: readonly string[],
  check: MailCheck,
  options: { given?: Readonly<Record<string, MailDomain>>; budget?: MailBudget; limit?: number },
): Promise<{ mail: Map<string, MailDomain>; checked: Set<string>; skipped: Set<string> }> {
  const mail = new Map<string, MailDomain>();
  const checked = new Set<string>();
  const given = options.given ?? {};
  const toCheck: string[] = [];
  for (const domain of domains) {
    // Only a settled answer is taken: one that failed is asked again.
    const answer = Object.hasOwn(given, domain) ? given[domain] : undefined;
    if (answer === 'ok' || answer === 'no_mail') mail.set(domain, answer);
    else toCheck.push(domain);
  }
  const deadline = options.budget ? Date.now() + options.budget.ms : Infinity;
  const allowed = options.budget
    ? Math.min(options.budget.domains, toCheck.length)
    : toCheck.length;
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(options.limit ?? 8, allowed) }, async () => {
      while (next < allowed && Date.now() < deadline) {
        const domain = toCheck[next] ?? '';
        next += 1;
        mail.set(domain, await check(domain));
        checked.add(domain);
      }
    }),
  );
  const skipped = new Set<string>();
  for (const domain of toCheck) {
    if (!mail.has(domain)) {
      mail.set(domain, 'unknown');
      skipped.add(domain);
    }
  }
  return { mail, checked, skipped };
}

/**
 * Reads a lead file and decides every row (plan 11.1): its columns (found by their usual headers,
 * or as `overrides` name them), what the database already holds, then each new address's mail
 * domain, checked once (or answered by `mail`, the preview's answers, on commit), within
 * `budget` when one is given. Writes nothing: `importLeads` stores the new ones. Throws
 * `CsvError` (naming the line and column) or `LeadImportError` (a column problem, with the
 * header) for a file it cannot read.
 */
export async function previewLeadImport(
  sql: postgres.Sql,
  input: {
    text: string;
    overrides?: Partial<Record<LeadColumn, string | null>>;
    dateOrder?: DateOrder;
    mail?: Readonly<Record<string, MailDomain>>;
    budget?: MailBudget;
    /** The most rows a file may have (the console's limit); none for the script. */
    maxRows?: number;
  },
  check: MailCheck,
): Promise<LeadImportPreview> {
  const order = input.dateOrder ?? 'iso';
  const { header, mapping, rows } = readLeadFile(input.text, input.overrides ?? {});
  if (input.maxRows !== undefined && rows.length > input.maxRows) {
    throw new LeadImportError(
      `The file has ${rows.length.toLocaleString('en-US')} rows: up to ${input.maxRows.toLocaleString('en-US')} go in at a time. Split it, and import each part.`,
      'too_many_rows',
      header,
    );
  }
  // What the database knows first, so no mail is checked for an address that is not new.
  const known = await knownAddresses(sql, addressesToLookUp(rows, order));
  const domains = domainsToCheck(rows, known, order);
  const { mail, checked, skipped } = await mailOf(domains, check, {
    ...(input.mail ? { given: input.mail } : {}),
    ...(input.budget ? { budget: input.budget } : {}),
  });
  // Whether DNS answered matters only for what this run looked up itself.
  const dnsDown = checked.size > 0 && check.dnsWorks ? !(await check.dnsWorks()) : false;
  const decisions = decideLeads(rows, known, mail, order);
  const named: Partial<Record<LeadColumn, string>> = {};
  for (const column of LEAD_COLUMNS) {
    const at = mapping[column];
    if (at !== undefined) named[column] = header[at] ?? '';
  }
  return {
    header,
    mapping: named,
    decisions,
    counts: countOutcomes(decisions),
    dnsDown,
    mail: Object.fromEntries([...mail].filter(([, answer]) => answer !== 'unknown')),
    unchecked: skipped.size,
  };
}

/** A lead as the console's list shows it (plan 14.2 Leads). */
export interface LeadRow {
  id: string;
  email: string;
  name: string | null;
  formDate: string | null;
  status: (typeof LEAD_STATUSES)[number];
  /** Its domain's mail check passed when it was imported. */
  mxOk: boolean;
  /** Its wave's start, or null while it waits for one (or its wave was unscheduled). */
  waveStartsAt: Date | null;
  createdAt: Date;
}

/**
 * Leads, newest first, `limit` at a time: all of them or those in one status, older than the lead
 * `before` (an ID from the previous page) when given.
 */
export async function listLeads(
  sql: postgres.Sql,
  options: { status?: (typeof LEAD_STATUSES)[number]; before?: string; limit: number },
): Promise<LeadRow[]> {
  const before = options.before && isUuid(options.before) ? options.before : null;
  return sql<LeadRow[]>`
    SELECT l.id, l.email, l.name, l.form_date::text AS "formDate", l.status, l.mx_ok AS "mxOk",
           CASE WHEN w.cancelled_at IS NULL THEN w.starts_at END AS "waveStartsAt",
           l.created_at AS "createdAt"
    FROM leads l LEFT JOIN lead_waves w ON w.id = l.wave_id
    WHERE (${options.status ?? null}::text IS NULL OR l.status = ${options.status ?? null})
      AND (${before}::uuid IS NULL
           OR (l.created_at, l.id) < (SELECT created_at, id FROM leads WHERE id = ${before}::uuid))
    ORDER BY l.created_at DESC, l.id DESC
    LIMIT ${options.limit}
  `;
}

/** How many leads are in each status. */
export async function leadStatusCounts(
  sql: postgres.Sql,
): Promise<Record<(typeof LEAD_STATUSES)[number], number>> {
  const rows = await sql<{ status: (typeof LEAD_STATUSES)[number]; count: number }[]>`
    SELECT status, count(*)::int AS count FROM leads GROUP BY status
  `;
  const counts = Object.fromEntries(LEAD_STATUSES.map((status) => [status, 0])) as Record<
    (typeof LEAD_STATUSES)[number],
    number
  >;
  for (const row of rows) counts[row.status] = row.count;
  return counts;
}
