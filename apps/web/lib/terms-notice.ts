import { createHash } from 'node:crypto';

import {
  announceTerms,
  TermsAnnouncementError,
  termsAnnouncements,
  termsAudience,
  type TermsAnnouncement,
  type TermsAnnouncementProblem,
} from '@sp/db';
import { earliestTermsStart, letterText, TERMS_RULES, type TermsRule } from '@sp/domain';
import { checkDraft, termsNotice, type Notice } from '@sp/emails';
import type postgres from 'postgres';
import { z } from 'zod';

import { describeFinding } from '../chrome/letter-copy';
import { tooSoon } from '../chrome/terms-copy';
import { parse, plainText, webConsoleDeps, withConsole, type ConsoleDeps } from './console';
import { webOurHosts, webPublicOrigin } from './env';
import { errorResponse } from './http';
import { legalText } from './legal';
import type { LegalDocument } from './legal-document';

/**
 * Announcing new Creator Terms (29.2 to 29.9; plan 14.2 Messages). The text on the site says which
 * version comes and when it starts; a founder says what kind of change it is, what is new and why,
 * reads the notice as every creator gets it, and announces exactly that. The worker then tells
 * them, by email and on their dashboard (`announceTerms`, `tellAboutTerms` in `@sp/db`).
 */

/** What of the text on the site counts here. */
export type TermsText = Pick<LegalDocument, 'version' | 'status' | 'effective'>;

export type TermsStand =
  | { state: 'draft'; version: string }
  /** Nobody has agreed to an earlier version. */
  | { state: 'nobody'; version: string; startsOn: string }
  /** Its first day has passed, so nobody can be told in time any more. */
  | { state: 'late'; version: string; startsOn: string }
  | { state: 'ready'; version: string; startsOn: string; creators: number }
  | {
      state: 'announced';
      version: string;
      startsOn: string;
      told: number;
      left: number;
      /** The first day in the text today: it can be edited after the announcement. */
      textStartsOn: string | null;
    };

/** Where the version on the site stands with the creators who agreed to an earlier one. */
export function termsStand(
  { version, status, effective }: TermsText,
  { announcements, creators }: { announcements: readonly TermsAnnouncement[]; creators: number },
  now: Date,
): TermsStand {
  const announced = announcements.find((one) => one.version === version);
  if (announced) {
    const { startsOn, told, left } = announced;
    return { state: 'announced', version, startsOn, told, left, textStartsOn: effective };
  }
  if (status === 'draft' || effective === null) return { state: 'draft', version };
  if (creators === 0) return { state: 'nobody', version, startsOn: effective };
  const inTime = TERMS_RULES.some((rule) => effective >= earliestTermsStart(rule, now));
  return inTime
    ? { state: 'ready', version, startsOn: effective, creators }
    : { state: 'late', version, startsOn: effective };
}

/** Where the version on the site stands now, and every one that was announced, the newest first. */
export async function termsNews(
  sql: postgres.Sql,
  now: Date,
  text: TermsText = legalText('creator'),
): Promise<{ stand: TermsStand; announcements: TermsAnnouncement[] }> {
  const [announcements, creators] = await Promise.all([
    termsAnnouncements(sql),
    termsAudience(sql, text.version, now),
  ]);
  return { stand: termsStand(text, { announcements, creators }, now), announcements };
}

/** The longest a founder's own words get: with the rest a notice stays under 20,000 characters. */
export const TERMS_WORDS_MAX = 4000;

/** What no notice may hold, whoever writes it: a link elsewhere, or a character nobody sees. */
const NEVER: ReadonlySet<string> = new Set(['link', 'hidden_character']);
/** Of slots the check says what is wrong with each; here nothing fills one at all. */
const SLOT = /\{\{|\}\}/;
const SLOTS: ReadonlySet<string> = new Set(['unknown_slot', 'malformed_slot', 'joined_slot']);
/** A figure as a reader takes it in, “28%” or “$1,000”: the check finds it a sign at a time. */
const FIGURE = /\p{Sc}?\p{N}(?:[\p{N}.,]*\p{N})?(?:\s?[%\p{Sc}])?/gu;
const IN_FIGURES: ReadonlySet<string> = new Set(['digit', 'currency_sign', 'percent_sign']);

type Field = 'rule' | 'whatIsNew' | 'why';

export interface TermsProblem {
  field: Field;
  says: string;
}

/** What `check` answers with. */
export interface ShownTerms {
  subject: string;
  body: string;
  /** How many creators get it. */
  creators: number;
  /** What the founder should look at once more, in words. */
  doubts: string[];
  /** Stands for exactly this notice when it is announced. */
  seen: string;
}

type Reading =
  | {
      ok: true;
      notice: Notice<'terms'>;
      text: { version: string; startsOn: string };
      shown: ShownTerms;
    }
  | { ok: false; response: Response };

export interface TermsNoticeDeps extends ConsoleDeps {
  /** The Creator Terms on the site. */
  text: () => TermsText;
}

const REFUSED: Readonly<Record<TermsAnnouncementProblem, { status: number; message: string }>> = {
  announced: {
    status: 409,
    message: 'Another founder announced this version already. Reload to see what they wrote.',
  },
  too_soon: { status: 422, message: 'This version starts too soon for that.' },
  nobody: {
    status: 422,
    message: 'Nobody has agreed to an earlier version, so there’s nobody to tell.',
  },
};

const words = z.string().max(TERMS_WORDS_MAX).transform(letterText);
const typedNotice = { rule: z.enum(TERMS_RULES), whatIsNew: words, why: words };

/**
 * A founder's words, with what keeps them out of a notice and what to look at once more. Those in
 * `optional` may be empty.
 */
export function readWords<Field extends string>(
  typed: Readonly<Record<Field, string>>,
  ourHosts: readonly string[],
  optional: readonly NoInfer<Field>[] = [],
): { problems: { field: Field; says: string }[]; doubts: string[] } {
  const problems: { field: Field; says: string }[] = [];
  const doubts: string[] = [];
  for (const field of Object.keys(typed) as Field[]) {
    const text = typed[field];
    if (!text && !optional.includes(field)) {
      problems.push({ field, says: 'Write something here first' });
    }
    if (SLOT.test(text)) {
      problems.push({ field, says: 'Nothing fills a slot here. Write the figure itself' });
    }
    const findings = checkDraft(text, { ourHosts });
    const figures = text.match(FIGURE) ?? [];
    // One link is found in several spellings, whole and in parts: the longest says it.
    const links = findings.flatMap(({ kind, found }) => (kind === 'link' ? found : []));
    for (const finding of findings) {
      const { kind, found } = finding;
      if (SLOTS.has(kind)) continue;
      if (kind === 'link' && links.some((link) => link !== found && link.includes(found))) continue;
      const whole = IN_FIGURES.has(kind) ? figures.filter((figure) => figure.includes(found)) : [];
      if (whole.length > 0) doubts.push(...whole.map((figure) => `The figure “${figure}”`));
      else if (NEVER.has(kind)) problems.push({ field, says: describeFinding(finding) });
      else doubts.push(describeFinding(finding));
    }
  }
  return { problems, doubts: [...new Set(doubts)] };
}

export function termsNoticeRoutes(
  getDeps: () => TermsNoticeDeps = () => ({
    ...webConsoleDeps(),
    text: () => legalText('creator'),
  }),
) {
  const answer = (body: object, status = 200) =>
    Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

  const refused = (request: Request, code: TermsAnnouncementProblem, message?: string) =>
    errorResponse(request, REFUSED[code].status, code, message ?? REFUSED[code].message);

  /** The notice as it would go out now, or why it cannot. */
  const read = async (
    request: Request,
    { sql, text }: TermsNoticeDeps,
    { rule, ...typed }: { rule: TermsRule; whatIsNew: string; why: string },
    now: Date,
  ): Promise<Reading> => {
    const { version, status, effective } = text();
    if (status === 'draft' || effective === null) {
      const says = 'The text on the site is a draft. It can be announced once it’s final.';
      return { ok: false, response: errorResponse(request, 409, 'terms_draft', says) };
    }
    const announcements = await termsAnnouncements(sql);
    if (announcements.some((one) => one.version === version)) {
      return { ok: false, response: refused(request, 'announced') };
    }
    const { problems, doubts }: { problems: TermsProblem[]; doubts: string[] } = readWords(
      typed,
      webOurHosts(),
    );
    if (effective < earliestTermsStart(rule, now)) {
      problems.unshift({ field: 'rule', says: tooSoon(rule, now) });
    }
    if (problems.length > 0) {
      const message = 'It can’t go out like this.';
      const error = { code: 'refused', message, problems };
      return { ok: false, response: answer({ error }, 422) };
    }
    const creators = await termsAudience(sql, version, now);
    if (creators === 0) return { ok: false, response: refused(request, 'nobody') };
    const notice = termsNotice({
      startsOn: new Date(`${effective}T00:00:00Z`),
      ...typed,
      sooner: rule === 'better_for_you' || rule === 'law' ? rule : null,
      origin: webPublicOrigin(),
    });
    const seen = createHash('sha256')
      .update(JSON.stringify([version, effective, rule, notice.subject, notice.body]))
      .digest('base64url');
    const { subject, body } = notice;
    return {
      ok: true,
      notice,
      text: { version, startsOn: effective },
      shown: { subject, body, creators, doubts, seen },
    };
  };
  const now = (deps: TermsNoticeDeps) => (deps.clock ?? (() => new Date()))();

  return {
    /**
     * POST `{ rule, whatIsNew, why }`: the notice as every creator would get it, how many that
     * are, and what to look at once more. It tells nobody and changes nothing.
     */
    check: (request: Request): Promise<Response> =>
      withConsole<object>(async () => {
        const deps = getDeps();
        const body = await parse(request, z.strictObject(typedNotice));
        if (!body.ok) return body.response;
        const reading = await read(request, deps, body.value, now(deps));
        return reading.ok ? answer(reading.shown) : reading.response;
      }, getDeps)(request, {}),

    /**
     * POST `{ rule, whatIsNew, why, seen, reason }`: announces the notice that the founder looked
     * at last (`seen`), audited. Nothing takes it back: a correction is a new version.
     */
    announce: (request: Request): Promise<Response> =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        const body = await parse(
          request,
          z.strictObject({ ...typedNotice, seen: z.string().max(100), reason: plainText(500) }),
        );
        if (!body.ok) return body.response;
        const { seen, reason, ...typed } = body.value;
        const at = now(deps);
        const reading = await read(request, deps, typed, at);
        if (!reading.ok) return reading.response;
        if (reading.shown.seen !== seen) {
          const says = 'This notice isn’t the one you looked at. Close this and look again.';
          return errorResponse(request, 409, 'notice_changed', says);
        }
        const { subject, body: said } = reading.notice;
        const terms = { ...reading.text, rule: typed.rule, subject, body: said };
        try {
          const by = { founderId: founder.userId, reason, now: at };
          return answer({ creators: await announceTerms(deps.sql, terms, by) });
        } catch (error) {
          if (!(error instanceof TermsAnnouncementError)) throw error;
          return refused(request, error.code);
        }
      }, getDeps)(request, {}),
  };
}
