import { type CsvRecord, parseCsv } from './csv';
import { canonicalEmail, normalizeEmail } from './email';

/**
 * The lead CSV import (plan 11.1, T28): map the columns, check and normalize each row, then sort
 * every row into one outcome. Pure: the mail-domain check and what the database already holds
 * come in as arguments, so the console's preview (M1a.20) and the script share these rules.
 */

export const LEAD_COLUMNS = ['email', 'name', 'formDate', 'channelUrl', 'notes'] as const;
export type LeadColumn = (typeof LEAD_COLUMNS)[number];

/** Header names each column is found under, compared lowercased with spaces and _ - removed. */
const ALIASES: Record<LeadColumn, readonly string[]> = {
  email: ['email', 'emailaddress', 'mail', 'e-mail'],
  name: ['name', 'fullname', 'yourname', 'firstname'],
  formDate: ['formdate', 'date', 'submitted', 'submittedat', 'timestamp', 'createdat'],
  channelUrl: ['channelurl', 'channel', 'channellink', 'twitch', 'youtube', 'url', 'link'],
  notes: ['notes', 'note', 'comment', 'comments', 'message'],
};

const key = (header: string) =>
  header
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');

/** Why a file's columns cannot be read: none of them, or which field is wrong. */
export type LeadImportProblem =
  'empty' | 'too_many_rows' | 'no_email' | 'unknown_header' | 'shared_column';

export class LeadImportError extends Error {
  constructor(
    message: string,
    readonly problem: LeadImportProblem,
    /** The file's header, when it has one, so the columns can be chosen again. */
    readonly header: readonly string[] = [],
    /** The header each field was read from so far. */
    readonly columns: Partial<Record<LeadColumn, string>> = {},
  ) {
    super(message);
    this.name = 'LeadImportError';
  }
}

/** Which column of the file holds each field; `email` is required. */
export type ColumnMapping = { email: number } & Partial<
  Record<Exclude<LeadColumn, 'email'>, number>
>;

/**
 * Finds each field's column by its header, or by the header named in `overrides` (null: the file
 * does not hold that field). Throws when no column holds the email, when an override names no
 * header, or when two fields share a column.
 */
export function mapColumns(
  header: readonly string[],
  overrides: Partial<Record<LeadColumn, string | null>> = {},
): ColumnMapping {
  const found: Partial<Record<LeadColumn, number>> = {};
  const fail = (message: string, problem: LeadImportProblem): never => {
    const columns: Partial<Record<LeadColumn, string>> = {};
    for (const column of LEAD_COLUMNS) {
      const at = found[column];
      if (at !== undefined) columns[column] = (header[at] ?? '').trim();
    }
    throw new LeadImportError(
      message,
      problem,
      header.map((h) => h.trim()),
      columns,
    );
  };
  let unknown: string | undefined;
  for (const column of LEAD_COLUMNS) {
    const named = overrides[column];
    if (named === null) continue;
    if (named !== undefined) {
      const at = header.findIndex((h) => h.trim() === named.trim());
      if (at === -1) unknown ??= named;
      else found[column] = at;
      continue;
    }
    const at = header.findIndex((h) => ALIASES[column].map(key).includes(key(h)));
    if (at !== -1) found[column] = at;
  }
  if (unknown !== undefined) fail(`No column is headed "${unknown}".`, 'unknown_header');
  if (found.email === undefined) {
    fail('No column holds the email address: choose the one that does.', 'no_email');
  }
  const used = Object.values(found);
  if (new Set(used).size !== used.length) {
    fail('Two fields are read from the same column: give each its own.', 'shared_column');
  }
  return found as ColumnMapping;
}

/** How a day-first or month-first date in the file reads (`--date-order`). */
export type DateOrder = 'iso' | 'mdy' | 'dmy';

/** A row as the file has it, with the line it starts on. */
export interface RawLead {
  line: number;
  email: string;
  name: string;
  formDate: string;
  channelUrl: string;
  notes: string;
}

/**
 * Each column's name, as columns are chosen by: its header, trimmed, as written; "Column 3" for
 * one with no header; "Notes (2)" for a header written a second time. Every name is the file's
 * own unless that is taken, and no two columns share one, so each column can be chosen.
 */
export function headerNames(fields: readonly string[]): string[] {
  const written = fields.map((field) => field.trim());
  const taken = new Set<string>();
  // A header as written keeps its name where it first appears; others go around it.
  const firstAt = new Map<string, number>();
  written.forEach((name, index) => {
    if (name !== '' && !firstAt.has(name)) firstAt.set(name, index);
  });
  for (const name of firstAt.keys()) taken.add(name);
  return written.map((name, index) => {
    if (name !== '' && firstAt.get(name) === index) return name;
    const stem = name === '' ? `Column ${index + 1}` : name;
    if (name === '' && !taken.has(stem)) {
      taken.add(stem);
      return stem;
    }
    let n = 2;
    while (taken.has(`${stem} (${n})`)) n += 1;
    taken.add(`${stem} (${n})`);
    return `${stem} (${n})`;
  });
}

/** Reads the file into raw rows: the header, then one row per record. */
export function readLeadFile(
  text: string,
  overrides: Partial<Record<LeadColumn, string | null>> = {},
  /** The most rows the file may have, checked before its columns (the console's limit). */
  maxRows?: number,
): { header: string[]; mapping: ColumnMapping; rows: RawLead[] } {
  const [first, ...records] = parseCsv(text);
  if (!first) throw new LeadImportError('The file is empty.', 'empty');
  const names = headerNames(first.fields);
  if (maxRows !== undefined && records.length > maxRows) {
    throw new LeadImportError(
      `The file has ${records.length.toLocaleString('en-US')} rows: up to ${maxRows.toLocaleString('en-US')} go in at a time. Split it, and import each part.`,
      'too_many_rows',
      names,
    );
  }
  const mapping = mapColumns(names, overrides);
  const cell = (record: CsvRecord, column: LeadColumn) => {
    const at = mapping[column];
    return at === undefined ? '' : (record.fields[at] ?? '').trim();
  };
  return {
    header: names,
    mapping,
    rows: records.map((record) => ({
      line: record.line,
      email: cell(record, 'email'),
      name: cell(record, 'name'),
      formDate: cell(record, 'formDate'),
      channelUrl: cell(record, 'channelUrl'),
      notes: cell(record, 'notes'),
    })),
  };
}

/**
 * A plain, practical address check: one @, a local part of at most 64 characters without spaces,
 * a domain of labels with a letter-only top level, 254 characters at most.
 */
const EMAIL =
  /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}@(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function isEmailSyntaxOk(address: string): boolean {
  if (address.length > 254) return false;
  const lowered = address.toLowerCase();
  if (!EMAIL.test(lowered)) return false;
  const local = lowered.slice(0, lowered.lastIndexOf('@'));
  return !local.startsWith('.') && !local.endsWith('.') && !local.includes('..');
}

const pad = (n: number) => String(n).padStart(2, '0');

/** A real calendar date as `YYYY-MM-DD`, or null. */
function isoDate(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    year < 2000 ||
    year > 2100
  ) {
    return null;
  }
  return `${year}-${pad(month)}-${pad(day)}`;
}

/**
 * The form date as `YYYY-MM-DD`: ISO dates and timestamps always; `12/8/2026` only with the
 * file's date order, because 3/4 means a different day in each. Anything else is null.
 */
export function parseFormDate(value: string, order: DateOrder = 'iso'): string | null {
  const text = value.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(text);
  if (iso) return isoDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const slashed = /^(\d{1,2})[/.](\d{1,2})[/.](\d{4})(?:[ T][\d:]+(?:\s?[ap]m)?)?$/i.exec(text);
  if (!slashed || order === 'iso') return null;
  const [a, b, year] = [Number(slashed[1]), Number(slashed[2]), Number(slashed[3])];
  return order === 'mdy' ? isoDate(year, a, b) : isoDate(year, b, a);
}

const CHANNEL_HOSTS = new Set([
  'twitch.tv',
  'www.twitch.tv',
  'm.twitch.tv',
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
]);

/** Twitch's own pages, where a channel's name would stand: `/videos/123` is a video. */
const TWITCH_PAGES = new Set(
  (
    'videos directory settings subscriptions drops inventory wallet search team friends popout ' +
    'moderator login signup downloads turbo products store event events'
  ).split(' '),
);

/**
 * A Twitch or YouTube channel link as `https://…`, or null: scheme added or upgraded, the host
 * one of theirs, and a path that names a channel (a Twitch name; a YouTube @handle, /channel/,
 * /c/ or /user/ URL). Still verified at sign-up (plan 11.1).
 */
export function channelUrlHint(value: string): string | null {
  const text = value.trim();
  if (!text) return null;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (!CHANNEL_HOSTS.has(host)) return null;
  const path = url.pathname.replace(/\/+$/, '');
  const twitch =
    host.endsWith('twitch.tv') &&
    /^\/[A-Za-z0-9_]{3,25}$/.test(path) &&
    !TWITCH_PAGES.has(path.slice(1).toLowerCase());
  const youtube =
    host.endsWith('youtube.com') &&
    /^\/(@[A-Za-z0-9._-]{3,30}|channel\/UC[A-Za-z0-9_-]{22}|c\/[^/]+|user\/[^/]+)$/.test(path);
  if (!twitch && !youtube) return null;
  return `https://${host}${path}`;
}

const LINKS_IN_TEXT =
  /(?<![\w.-])(?:https?:\/\/)?(?:www\.|m\.)?(?:twitch\.tv\/[A-Za-z0-9_]{3,25}|youtube\.com\/(?:@[A-Za-z0-9._-]{3,30}|channel\/UC[A-Za-z0-9_-]{22}|c\/[^\s/,;]{1,300}|user\/[^\s/,;]{1,300}))/gi;

/** Every channel link written in free text, each once, in the order written. */
export function channelUrlsInText(text: string): string[] {
  const urls = new Set<string>();
  for (const [link] of text.matchAll(LINKS_IN_TEXT)) {
    // What ends the sentence is not part of the name.
    const url = channelUrlHint(link.replace(/[.,:;!?)\]}>"'’”*]+$/, ''));
    if (url) urls.add(url);
  }
  return [...urls];
}

/** The first channel link written in free text (the notes), by pattern (plan 11.1). */
export const channelUrlInText = (text: string): string | null => channelUrlsInText(text)[0] ?? null;

/** A row that passed its own checks, ready to compare with the database. */
export interface CheckedLead {
  line: number;
  email: string;
  emailNormalized: string;
  domain: string;
  name: string | null;
  formDate: string | null;
  channelUrlHint: string | null;
  /** What was dropped from an otherwise good row (a date or link that did not read). */
  warnings: string[];
}

export type RowRejection = 'missing_email' | 'bad_syntax';

/** One row's own checks: an address that reads as one, normalized; the rest kept if it reads. */
export function checkLeadRow(
  raw: RawLead,
  order: DateOrder = 'iso',
): { ok: true; lead: CheckedLead } | { ok: false; line: number; reason: RowRejection } {
  const address = raw.email.trim();
  if (!address) return { ok: false, line: raw.line, reason: 'missing_email' };
  if (!isEmailSyntaxOk(address)) return { ok: false, line: raw.line, reason: 'bad_syntax' };
  const email = canonicalEmail(address);
  const warnings: string[] = [];
  const formDate = raw.formDate ? parseFormDate(raw.formDate, order) : null;
  if (raw.formDate && !formDate) warnings.push(`form date "${raw.formDate}" not understood`);
  let hint = raw.channelUrl ? channelUrlHint(raw.channelUrl) : null;
  if (raw.channelUrl && !hint)
    warnings.push(`"${raw.channelUrl}" is not a Twitch or YouTube channel`);
  if (!hint && raw.notes) hint = channelUrlInText(raw.notes);
  return {
    ok: true,
    lead: {
      line: raw.line,
      email,
      emailNormalized: normalizeEmail(email),
      domain: email.slice(email.lastIndexOf('@') + 1),
      name: raw.name ? raw.name.slice(0, 200) : null,
      formDate,
      channelUrlHint: hint,
      warnings,
    },
  };
}

/** What a domain's mail check found: mail goes there, it does not, or the lookup failed. */
export type MailDomain = 'ok' | 'no_mail' | 'unknown';

/** Every row's outcome (design 7.2 CSV import: New, Duplicate, Bad domain, Suppressed). */
export type LeadOutcome =
  | 'new'
  | 'missing_email'
  | 'bad_syntax'
  | 'duplicate_in_file'
  | 'already_a_lead'
  | 'already_a_creator'
  | 'left'
  | 'suppressed'
  | 'bad_domain';

export const OUTCOME_TEXT: Record<LeadOutcome, string> = {
  new: 'New',
  missing_email: 'No email address',
  bad_syntax: 'Not an email address',
  duplicate_in_file: 'Same address as an earlier row',
  already_a_lead: 'Already a lead',
  already_a_creator: 'Already a creator',
  left: 'Was a creator, and deleted their account',
  suppressed: 'Unsubscribed, bounced or complained before',
  bad_domain: 'The domain takes no mail',
};

export interface LeadDecision {
  line: number;
  outcome: LeadOutcome;
  /** Set for `new`: the row to store, with `mxOk` false when the lookup failed. */
  lead?: CheckedLead & { mxOk: boolean };
  /** The address as the file has it, for the report. */
  email: string;
  warnings: string[];
}

/** What the database already holds, by normalized address. */
export interface KnownAddresses {
  leads: ReadonlySet<string>;
  creators: ReadonlySet<string>;
  /** Joined from the form, and deleted their account since. */
  left: ReadonlySet<string>;
  suppressed: ReadonlySet<string>;
}

/**
 * Sorts every row: its own checks first, then the first row with an address wins over later ones,
 * then suppressions, creators, who left and leads (in that order), then the mail check. A domain whose
 * lookup failed is not a reason to drop a lead: it is kept, marked `mx_ok = false`.
 */
export function decideLeads(
  rows: readonly RawLead[],
  known: KnownAddresses,
  mail: ReadonlyMap<string, MailDomain>,
  order: DateOrder = 'iso',
): LeadDecision[] {
  const seen = new Set<string>();
  return rows.map((raw): LeadDecision => {
    const checked = checkLeadRow(raw, order);
    if (!checked.ok)
      return { line: raw.line, outcome: checked.reason, email: raw.email, warnings: [] };
    const { lead } = checked;
    const base = { line: raw.line, email: lead.email, warnings: lead.warnings };
    if (seen.has(lead.emailNormalized)) return { ...base, outcome: 'duplicate_in_file' };
    seen.add(lead.emailNormalized);
    if (known.suppressed.has(lead.emailNormalized)) return { ...base, outcome: 'suppressed' };
    if (known.creators.has(lead.emailNormalized)) return { ...base, outcome: 'already_a_creator' };
    if (known.left.has(lead.emailNormalized)) return { ...base, outcome: 'left' };
    if (known.leads.has(lead.emailNormalized)) return { ...base, outcome: 'already_a_lead' };
    const domain = mail.get(lead.domain) ?? 'unknown';
    if (domain === 'no_mail') return { ...base, outcome: 'bad_domain' };
    const warnings =
      domain === 'unknown'
        ? [...lead.warnings, `mail check for ${lead.domain} failed; kept`]
        : lead.warnings;
    return { ...base, warnings, outcome: 'new', lead: { ...lead, mxOk: domain === 'ok' } };
  });
}

/** The normalized addresses of the rows that passed their own checks: what to ask the database. */
export function addressesToLookUp(rows: readonly RawLead[], order: DateOrder = 'iso'): string[] {
  const addresses = new Set<string>();
  for (const raw of rows) {
    const checked = checkLeadRow(raw, order);
    if (checked.ok) addresses.add(checked.lead.emailNormalized);
  }
  return [...addresses];
}

/**
 * The domains whose mail to check: only of rows that could still be new (their own checks passed,
 * the first with their address, not already known), each once.
 */
export function domainsToCheck(
  rows: readonly RawLead[],
  known: KnownAddresses,
  order: DateOrder = 'iso',
): string[] {
  const seen = new Set<string>();
  const domains = new Set<string>();
  for (const raw of rows) {
    const checked = checkLeadRow(raw, order);
    if (!checked.ok || seen.has(checked.lead.emailNormalized)) continue;
    seen.add(checked.lead.emailNormalized);
    const address = checked.lead.emailNormalized;
    if (Object.values(known).some((addresses: ReadonlySet<string>) => addresses.has(address))) {
      continue;
    }
    domains.add(checked.lead.domain);
  }
  return [...domains];
}

/** How many rows got each outcome, every outcome listed. */
export function countOutcomes(decisions: readonly LeadDecision[]): Record<LeadOutcome, number> {
  const counts = Object.fromEntries(
    (Object.keys(OUTCOME_TEXT) as LeadOutcome[]).map((outcome) => [outcome, 0]),
  ) as Record<LeadOutcome, number>;
  for (const decision of decisions) counts[decision.outcome] += 1;
  return counts;
}
