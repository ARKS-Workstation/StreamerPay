import { randomUUID } from 'node:crypto';

import { claudeEnvironmentSchema, loadEnvironment, terms } from '@sp/config';
import { importReplies, replyingLeads } from '@sp/db';
import {
  channelUrlHint,
  CsvError,
  REPLY_OUTCOME_TEXT,
  ReplyImportError,
  type ReplyImportOutcome,
  type ReplyImportRow,
} from '@sp/domain';
import {
  claudeClient,
  csvFileReplies,
  mboxReplies,
  previewReplyImport,
  startsLikeMbox,
  type Claude,
  type ReadingBudget,
} from '@sp/integrations';
import { z } from 'zod';

import { parse, webConsoleDeps, withConsole, type ConsoleDeps } from './console';
import { errorResponse, readBytes } from './http';
import { webLogger } from './log';

/**
 * The console's import of old replies (plan 11.1 step 4, 14.2 Leads): a founder uploads an export
 * of the mailbox that got the replies to the form's automatic email, sees the channel link found
 * for each lead and who asked us to stop, and imports what they ticked, audited. What the replies
 * say is read while the request lasts and kept nowhere, and none of them makes a lead. The rules
 * are the script's (`pnpm leads:import-replies`), which also takes a whole mailbox.
 */

/** The largest file the console takes; a larger export goes to the script. */
export const REPLY_FILE_LIMIT = 10_000_000;

/** What Claude reads for one upload, so that its answer comes within a minute. */
export const REPLY_READING_BUDGET: ReadingBudget = { leads: 60, ms: 40_000 };

/** The most links, and the most requests to stop, that one import takes: those a page shows. */
export const REPLY_ROWS_LIMIT = 500;

/** The outcome tiles: every message is in one of them. */
export const REPLY_TILES = [
  { key: 'link', label: 'New links', outcomes: ['link'] },
  { key: 'stop', label: 'Asked to stop', outcomes: ['stop'] },
  { key: 'no_link', label: 'No link found', outcomes: ['no_link', 'unread'] },
  {
    key: 'known',
    label: 'Nothing new',
    outcomes: ['has_link', 'other_reply', 'already_a_creator', 'suppressed'],
  },
  { key: 'not_a_lead', label: 'Not a lead', outcomes: ['not_a_lead'] },
  { key: 'skipped', label: 'Automatic', outcomes: ['automatic', 'unreadable'] },
] as const satisfies readonly {
  key: string;
  label: string;
  outcomes: readonly ReplyImportOutcome[];
}[];

export interface ReplyImportDeps extends ConsoleDeps {
  /** Null without a key: then only the search looks for links. */
  claude: Claude | null;
}

let claude: Claude | null | undefined;

/** The web app's own dependencies, created on first use. */
export function webReplyImportDeps(): ReplyImportDeps {
  if (claude === undefined) {
    const { ANTHROPIC_API_KEY: apiKey } = loadEnvironment(claudeEnvironmentSchema);
    claude = apiKey
      ? claudeClient({
          apiKey,
          model: terms.ai_model,
          log: (usage) => webLogger().info(usage, 'claude answered'),
        })
      : null;
  }
  return { ...webConsoleDeps(), claude };
}

/** A link for a lead, as the founder ticks it. */
export interface FoundLink {
  at: number;
  leadId: string;
  email: string;
  url: string;
  /** Claude read the name in their words, or a search found the link. */
  byClaude: boolean;
  unsure: boolean;
}

/** Someone who asked us to stop writing. */
export interface FoundStop {
  at: number;
  leadId: string;
  email: string;
}

/** The preview's answer: what the page shows before the founder imports. */
export interface ReplyPreviewAnswer {
  /** What a place in the file is called. */
  unit: 'message' | 'line';
  tiles: { key: string; label: string; count: number }[];
  /** At most REPLY_ROWS_LIMIT of each; `linksTotal` and `stopsTotal` count them all. */
  links: FoundLink[];
  linksTotal: number;
  stops: FoundStop[];
  stopsTotal: number;
  /** Leads' replies that bring nothing, with the reason; never those of anyone else. */
  rest: { at: number; email: string; reason: string }[];
  restTotal: number;
  /** Replies without a link that Claude did not read, and why, when there are any. */
  unread: { count: number; why: 'no_key' | 'no_answer' | 'too_many' } | null;
}

const REST: ReadonlySet<ReplyImportOutcome> = new Set([
  'no_link',
  'unread',
  'has_link',
  'already_a_creator',
  'suppressed',
]);

function answer(
  rows: readonly ReplyImportRow[],
  about: { unit: ReplyPreviewAnswer['unit']; hasClaude: boolean; problem: string | null },
): ReplyPreviewAnswer {
  const count = (outcomes: readonly ReplyImportOutcome[]) =>
    rows.filter(({ outcome }) => outcomes.includes(outcome)).length;
  const links = rows.flatMap(({ at, email, outcome, leadId, url, by, unsure }) =>
    outcome === 'link' && leadId && url
      ? [{ at, leadId, email: email ?? '', url, byClaude: by === 'model', unsure: unsure === true }]
      : [],
  );
  const stops = rows.flatMap(({ at, email, outcome, leadId }) =>
    outcome === 'stop' && leadId ? [{ at, leadId, email: email ?? '' }] : [],
  );
  const rest = rows.filter(({ outcome }) => REST.has(outcome));
  const unread = count(['unread']);
  const why = !about.hasClaude ? 'no_key' : about.problem ? 'no_answer' : 'too_many';
  return {
    unit: about.unit,
    tiles: REPLY_TILES.map(({ key, label, outcomes }) => ({ key, label, count: count(outcomes) })),
    links: links.slice(0, REPLY_ROWS_LIMIT),
    linksTotal: links.length,
    stops: stops.slice(0, REPLY_ROWS_LIMIT),
    stopsTotal: stops.length,
    rest: rest.slice(0, REPLY_ROWS_LIMIT).map(({ at, email, outcome }) => ({
      at,
      email: email ?? '',
      reason: REPLY_OUTCOME_TEXT[outcome],
    })),
    restTotal: rest.length,
    unread: unread > 0 ? { count: unread, why } : null,
  };
}

const importBody = z
  .object({
    file: z.string().trim().min(1).max(200),
    links: z
      .array(
        z.object({
          leadId: z.uuid(),
          url: z
            .string()
            .max(300)
            .refine((url) => channelUrlHint(url) === url),
        }),
      )
      .max(REPLY_ROWS_LIMIT),
    stops: z.array(z.uuid()).max(REPLY_ROWS_LIMIT),
  })
  .refine(({ links, stops }) => links.length + stops.length > 0);

/** Enough for as many links and stops as one import takes. */
const IMPORT_BODY_LIMIT = 500_000;

export function replyImportRoutes(getDeps: () => ReplyImportDeps = webReplyImportDeps) {
  return {
    /** POST the file itself, an mbox or a CSV: what each reply brings. Writes nothing. */
    preview: (request: Request) =>
      withConsole<object>(async () => {
        const deps = getDeps();
        const body = await readBytes(
          request,
          REPLY_FILE_LIMIT,
          /^application\/octet-stream\s*(;|$)/i,
          'the file itself',
        );
        if (!body.ok) return body.response;
        const mbox = startsLikeMbox(body.bytes);
        try {
          const { rows, problem } = await previewReplyImport(
            mbox ? mboxReplies([body.bytes]) : csvFileReplies(body.bytes),
            {
              leadOf: await replyingLeads(deps.sql),
              claude: deps.claude,
              budget: REPLY_READING_BUDGET,
            },
          );
          return Response.json(
            answer(rows, {
              unit: mbox ? 'message' : 'line',
              hasClaude: deps.claude !== null,
              problem,
            }),
            { headers: { 'Cache-Control': 'no-store' } },
          );
        } catch (error) {
          if (!(error instanceof CsvError) && !(error instanceof ReplyImportError)) throw error;
          const columns = error instanceof ReplyImportError && error.header.length > 0;
          return errorResponse(
            request,
            422,
            'unreadable_file',
            `${error.message}${columns ? ' Name its columns From, Body, Subject and Date.' : ''}`,
          );
        }
      }, getDeps)(request, {}),

    /**
     * POST `{ file, links: [{ leadId, url }], stops: [leadId] }`: gives leads without a link the
     * ones ticked, and stops writing to those who asked, audited.
     */
    import: (request: Request) =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        const body = await parse(request, importBody, IMPORT_BODY_LIMIT);
        if (!body.ok) return body.response;
        const { file, links, stops } = body.value;
        const done = await importReplies(
          deps.sql,
          { links, stops },
          {
            id: randomUUID(),
            actor: `founder:${founder.userId}`,
            file,
            now: (deps.clock ?? (() => new Date()))(),
          },
        );
        return Response.json(done, { headers: { 'Cache-Control': 'no-store' } });
      }, getDeps)(request, {}),
  };
}
