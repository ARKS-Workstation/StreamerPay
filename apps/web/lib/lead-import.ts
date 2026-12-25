import { createHash, randomUUID } from 'node:crypto';

import {
  importLeads,
  previewLeadImport,
  type LeadImportPreview,
  type MailBudget,
  type MailCheck,
  type NewLead,
} from '@sp/db';
import {
  CsvError,
  LEAD_COLUMNS,
  LeadImportError,
  OUTCOME_TEXT,
  REQUEST_ID_HEADER,
  loadKeyrings,
  type Keyring,
  type LeadColumn,
  type LeadDecision,
  type LeadOutcome,
} from '@sp/domain';
import { createMailDomainChecker } from '@sp/integrations';
import { z } from 'zod';

import { parse, webConsoleDeps, withConsole, type ConsoleDeps } from './console';
import { webEnvironment } from './env';
import { errorResponse } from './http';

/**
 * The console's lead import (plan 11.1, 14.2 Leads, design 7.2 CSV import): a founder uploads the
 * form's CSV, checks which column holds each field, sees every row's outcome, and imports the new
 * ones, audited. The rules are the script's (`previewLeadImport` in @sp/db). The commit reads the
 * file again with the preview's mail answers (no lookups of its own) and writes only if its new
 * leads are exactly those the founder saw, by digest.
 */

/** The largest file the console takes: some 20 000 rows of a form export. */
export const LEAD_FILE_LIMIT = 2_000_000;

/** The outcome tiles (design 7.2: New, Duplicate, Bad domain, Suppressed, and rows with no address). */
export const OUTCOME_TILES = [
  { key: 'new', label: 'New', outcomes: ['new'] },
  {
    key: 'duplicate',
    label: 'Duplicate',
    outcomes: ['duplicate_in_file', 'already_a_lead', 'already_a_creator', 'left'],
  },
  { key: 'bad_domain', label: 'Bad domain', outcomes: ['bad_domain'] },
  { key: 'suppressed', label: 'Suppressed', outcomes: ['suppressed'] },
  { key: 'no_address', label: 'No address', outcomes: ['missing_email', 'bad_syntax'] },
] as const satisfies readonly { key: string; label: string; outcomes: readonly LeadOutcome[] }[];

/**
 * The most rows one console import takes: a form export is some hundreds; a bigger file is split.
 * It also bounds the mail answers a request carries, since a file has at most a domain a row.
 */
export const LEAD_ROWS_LIMIT = 5000;

/**
 * The mail checking one preview may do: every domain of the file, but for 15 seconds at most;
 * past that a domain is left unchecked and its leads kept (plan 11.1: a failed check never drops
 * a lead), and the next preview checks it.
 */
export const MAIL_BUDGET: MailBudget = { domains: LEAD_ROWS_LIMIT, ms: 15_000 };

export interface LeadImportDeps extends ConsoleDeps {
  /** A mail check for one request: answers are not kept from one request to the next. */
  mail: () => MailCheck;
  /** What the addresses of those who deleted their account are hashed with. */
  keys: () => Keyring;
}

/**
 * The mail-domain checks the fixture CSV expects (`tools/leads-import/fixtures`), for the UI
 * checks' server only: no DNS, and the same answers on every run.
 */
const FIXTURE_MAIL: Readonly<Record<string, 'no_mail' | 'unknown'>> = {
  'nomail.example': 'no_mail',
  'slowdns.example': 'unknown',
};

const fixtureMail: MailCheck = Object.assign(
  async (domain: string) => FIXTURE_MAIL[domain] ?? ('ok' as const),
  { dnsWorks: async () => true },
);

/**
 * The web app's: real DNS with a new checker per request (a DNS blip or a timed-out domain is
 * asked again next time), or the fixture's answers when a test server asks for them.
 */
export function webLeadImportDeps(): LeadImportDeps {
  const env = webEnvironment();
  const fixture =
    process.env.LEAD_MAIL_CHECK === 'fixture' &&
    (env.APP_ENV === 'test' || env.APP_ENV === 'development');
  return {
    ...webConsoleDeps(),
    mail: fixture ? () => fixtureMail : () => createMailDomainChecker(),
    keys: () => loadKeyrings().accountHash,
  };
}

/** A column's name: a header can be a whole form question, so it may be long. */
const columnName = z.string().trim().min(1).max(2000).nullable();
/** Mail answers from an earlier preview of the file: at most one a row. */
const mailAnswers = z
  .record(z.string().min(1).max(253), z.enum(['ok', 'no_mail', 'unknown']))
  .refine((answers) => Object.keys(answers).length <= LEAD_ROWS_LIMIT)
  .default({});
const fileBody = z.object({
  text: z.string().min(1).max(LEAD_FILE_LIMIT),
  file: z.string().trim().min(1).max(200),
  /** The header each field is read from; null: the file does not hold it. */
  columns: z
    .object(Object.fromEntries(LEAD_COLUMNS.map((c) => [c, columnName.optional()])))
    .partial()
    .default({}),
  dateOrder: z.enum(['iso', 'mdy', 'dmy']).default('iso'),
  mail: mailAnswers,
});
type FileBody = z.infer<typeof fileBody>;

/** A row the preview lists: one not imported, or imported with a note. */
export interface PreviewRow {
  line: number;
  email: string;
  outcome: LeadOutcome;
  reason: string;
  notes: string[];
}

/** The preview's answer: what the page shows before the founder imports. */
export interface PreviewAnswer {
  header: string[];
  columns: LeadImportPreview['mapping'];
  tiles: { key: string; label: string; count: number }[];
  /** Rows not imported, then rows imported with a note; at most ROWS_SHOWN. */
  rows: PreviewRow[];
  /** All such rows, when more than are shown. */
  rowsTotal: number;
  newLeads: number;
  /** The new leads as the import will write them, hashed: the commit must match it. */
  digest: string;
  dnsDown: boolean;
  /** Domains not checked within the budget; their leads are kept, unchecked. */
  unchecked: number;
  /** The mail answers, sent back with a later preview or the commit. */
  mail: LeadImportPreview['mail'];
}

/** A file whose columns cannot be read as chosen: its header, to choose them again. */
export interface ColumnsProblem {
  error: { code: 'columns'; message: string; requestId: string };
  header: string[];
  columns: Partial<Record<LeadColumn, string>>;
}

const ROWS_SHOWN = 500;

const newLeads = (preview: LeadImportPreview): NewLead[] =>
  preview.decisions.flatMap((d) => (d.lead ? [d.lead] : []));

/** A digest of exactly what the import writes, in file order. */
function digestOf(leads: readonly NewLead[]): string {
  const hash = createHash('sha256');
  for (const lead of leads) {
    hash.update(
      JSON.stringify([
        lead.email,
        lead.emailNormalized,
        lead.name,
        lead.formDate,
        lead.channelUrlHint,
        lead.mxOk,
      ]),
    );
    hash.update('\n');
  }
  return hash.digest('hex');
}

function answer(preview: LeadImportPreview): PreviewAnswer {
  const listed = [
    ...preview.decisions.filter((d) => d.outcome !== 'new'),
    ...preview.decisions.filter((d) => d.outcome === 'new' && d.warnings.length > 0),
  ];
  const row = (d: LeadDecision): PreviewRow => ({
    line: d.line,
    email: d.email,
    outcome: d.outcome,
    reason: d.outcome === 'new' ? 'Imported with a note' : OUTCOME_TEXT[d.outcome],
    notes: d.warnings,
  });
  return {
    header: preview.header,
    columns: preview.mapping,
    tiles: OUTCOME_TILES.map((tile) => ({
      key: tile.key,
      label: tile.label,
      count: tile.outcomes.reduce((sum, outcome) => sum + preview.counts[outcome], 0),
    })),
    rows: listed.slice(0, ROWS_SHOWN).map(row),
    rowsTotal: listed.length,
    newLeads: preview.counts.new,
    digest: digestOf(newLeads(preview)),
    dnsDown: preview.dnsDown,
    unchecked: preview.unchecked,
    mail: preview.mail,
  };
}

export function leadImportRoutes(getDeps: () => LeadImportDeps = webLeadImportDeps) {
  /**
   * Reads the file as the body says, or answers why it cannot be read: a broken file names the
   * line and column; a column problem gives the header back so the columns can be chosen again.
   * The commit looks nothing up: it decides with the preview's mail answers.
   */
  const prepare = async (
    request: Request,
    deps: LeadImportDeps,
    body: FileBody,
    commit: boolean,
  ): Promise<{ ok: true; preview: LeadImportPreview } | { ok: false; response: Response }> => {
    try {
      const preview = await previewLeadImport(
        deps.sql,
        {
          text: body.text,
          overrides: body.columns as Partial<Record<LeadColumn, string | null>>,
          dateOrder: body.dateOrder,
          mail: body.mail,
          budget: commit ? { domains: 0, ms: 0 } : MAIL_BUDGET,
          maxRows: LEAD_ROWS_LIMIT,
          keys: deps.keys(),
        },
        deps.mail(),
      );
      return { ok: true, preview };
    } catch (error) {
      if (
        error instanceof LeadImportError &&
        error.problem !== 'empty' &&
        error.problem !== 'too_many_rows'
      ) {
        const problem: ColumnsProblem = {
          error: {
            code: 'columns',
            message: error.message,
            requestId: request.headers.get(REQUEST_ID_HEADER) ?? '',
          },
          header: [...error.header],
          columns: error.columns,
        };
        return {
          ok: false,
          response: Response.json(problem, {
            status: 422,
            headers: { 'Cache-Control': 'no-store' },
          }),
        };
      }
      if (error instanceof CsvError || error instanceof LeadImportError) {
        return {
          ok: false,
          response: errorResponse(request, 422, 'unreadable_file', error.message),
        };
      }
      throw error;
    }
  };

  return {
    /**
     * POST `{ text, file, columns?, dateOrder?, mail? }`: every row's outcome; writes nothing.
     * `mail` (from an earlier preview of the file) spares looking the same domains up again.
     */
    preview: (request: Request) =>
      withConsole<object>(async () => {
        const deps = getDeps();
        const body = await parse(request, fileBody, LEAD_FILE_LIMIT * 2);
        if (!body.ok) return body.response;
        const prepared = await prepare(request, deps, body.value, false);
        if (!prepared.ok) return prepared.response;
        return Response.json(answer(prepared.preview), {
          headers: { 'Cache-Control': 'no-store' },
        });
      }, getDeps)(request, {}),

    /**
     * POST `{ text, file, columns?, dateOrder?, mail, expectDigest }`: imports the new leads,
     * audited. The file is read again with the preview's mail answers; if its new leads are no
     * longer exactly those the founder saw (`expectDigest`: someone imported or unsubscribed in
     * between, or another file was sent), nothing is written and the preview must be redone.
     */
    import: (request: Request) =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        const body = await parse(
          request,
          fileBody.extend({ expectDigest: z.string().regex(/^[0-9a-f]{64}$/) }),
          LEAD_FILE_LIMIT * 2,
        );
        if (!body.ok) return body.response;
        const prepared = await prepare(request, deps, body.value, true);
        if (!prepared.ok) return prepared.response;
        const leads = newLeads(prepared.preview);
        if (leads.length === 0 || digestOf(leads) !== body.value.expectDigest) {
          return errorResponse(
            request,
            409,
            'changed',
            `The file’s new leads changed since you checked it: it now has ${leads.length === 1 ? '1 new lead' : `${leads.length} new leads`}. Check them again.`,
          );
        }
        const imported = await importLeads(deps.sql, leads, {
          id: randomUUID(),
          actor: `founder:${founder.userId}`,
          file: body.value.file,
          now: (deps.clock ?? (() => new Date()))(),
        });
        return Response.json({ imported }, { headers: { 'Cache-Control': 'no-store' } });
      }, getDeps)(request, {}),
  };
}
