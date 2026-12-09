import { randomUUID } from 'node:crypto';

import { importLeads, previewLeadImport, type LeadImportPreview, type MailCheck } from '@sp/db';
import {
  CsvError,
  LEAD_COLUMNS,
  LeadImportError,
  OUTCOME_TEXT,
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
 * ones, audited. The rules are the script's (`previewLeadImport` in @sp/db), run again on commit
 * so what is written is what the founder saw.
 */

/** The largest file the console takes: some 20 000 rows of a form export. */
export const LEAD_FILE_LIMIT = 2_000_000;

/** The outcome tiles (design 7.2: New, Duplicate, Bad domain, Suppressed, and rows with no address). */
export const OUTCOME_TILES = [
  { key: 'new', label: 'New', outcomes: ['new'] },
  {
    key: 'duplicate',
    label: 'Duplicate',
    outcomes: ['duplicate_in_file', 'already_a_lead', 'already_a_creator'],
  },
  { key: 'bad_domain', label: 'Bad domain', outcomes: ['bad_domain'] },
  { key: 'suppressed', label: 'Suppressed', outcomes: ['suppressed'] },
  { key: 'no_address', label: 'No address', outcomes: ['missing_email', 'bad_syntax'] },
] as const satisfies readonly { key: string; label: string; outcomes: readonly LeadOutcome[] }[];

export interface LeadImportDeps extends ConsoleDeps {
  /** How each domain's mail is checked. */
  mail: MailCheck;
}

/**
 * The mail-domain checks the fixture CSV expects (`tools/leads-import/fixtures`), for the UI
 * checks' server only: no DNS, and the same answers on every run.
 */
const FIXTURE_MAIL: Readonly<Record<string, 'no_mail' | 'unknown'>> = {
  'nomail.example': 'no_mail',
  'slowdns.example': 'unknown',
};

let checker: MailCheck | undefined;

/** The web app's: real DNS, or the fixture's answers when a test server asks for them. */
export function webLeadImportDeps(): LeadImportDeps {
  const env = webEnvironment();
  const fixture =
    process.env.LEAD_MAIL_CHECK === 'fixture' &&
    (env.APP_ENV === 'test' || env.APP_ENV === 'development');
  checker ??= fixture
    ? Object.assign(async (domain: string) => FIXTURE_MAIL[domain] ?? ('ok' as const), {
        dnsWorks: async () => true,
      })
    : createMailDomainChecker();
  return { ...webConsoleDeps(), mail: checker };
}

const columnName = z.string().trim().min(1).max(200).nullable();
const fileBody = z.object({
  text: z.string().min(1).max(LEAD_FILE_LIMIT),
  file: z.string().trim().min(1).max(200),
  /** The header each field is read from; null: the file does not hold it. */
  columns: z
    .object(Object.fromEntries(LEAD_COLUMNS.map((c) => [c, columnName.optional()])))
    .partial()
    .default({}),
  dateOrder: z.enum(['iso', 'mdy', 'dmy']).default('iso'),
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
  dnsDown: boolean;
}

const ROWS_SHOWN = 500;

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
    dnsDown: preview.dnsDown,
  };
}

export function leadImportRoutes(getDeps: () => LeadImportDeps = webLeadImportDeps) {
  /** Reads the file as the body says, or answers why it cannot be read. */
  const prepare = async (
    request: Request,
    deps: LeadImportDeps,
    body: FileBody,
  ): Promise<{ ok: true; preview: LeadImportPreview } | { ok: false; response: Response }> => {
    try {
      const preview = await previewLeadImport(
        deps.sql,
        {
          text: body.text,
          overrides: body.columns as Partial<Record<(typeof LEAD_COLUMNS)[number], string | null>>,
          dateOrder: body.dateOrder,
        },
        deps.mail,
      );
      return { ok: true, preview };
    } catch (error) {
      // A file it cannot read: the message names the line (CsvError) or the column.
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
    /** POST `{ text, file, columns?, dateOrder? }`: every row's outcome; writes nothing. */
    preview: (request: Request) =>
      withConsole<object>(async () => {
        const deps = getDeps();
        const body = await parse(request, fileBody, LEAD_FILE_LIMIT * 2);
        if (!body.ok) return body.response;
        const prepared = await prepare(request, deps, body.value);
        if (!prepared.ok) return prepared.response;
        return Response.json(answer(prepared.preview), {
          headers: { 'Cache-Control': 'no-store' },
        });
      }, getDeps)(request, {}),

    /**
     * POST `{ text, file, columns?, dateOrder?, expectNew }`: imports the new leads, audited. The
     * file is read again; if its new leads are no longer the `expectNew` the founder saw (someone
     * imported or unsubscribed in between), nothing is written and the preview must be redone.
     */
    import: (request: Request) =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        const body = await parse(
          request,
          fileBody.extend({ expectNew: z.number().int().min(1) }),
          LEAD_FILE_LIMIT * 2,
        );
        if (!body.ok) return body.response;
        const prepared = await prepare(request, deps, body.value);
        if (!prepared.ok) return prepared.response;
        const leads = prepared.preview.decisions.flatMap((d) => (d.lead ? [d.lead] : []));
        if (leads.length !== body.value.expectNew) {
          return errorResponse(
            request,
            409,
            'changed',
            `The file now has ${leads.length} new ${leads.length === 1 ? 'lead' : 'leads'}, not ${body.value.expectNew}. Check it again.`,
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
