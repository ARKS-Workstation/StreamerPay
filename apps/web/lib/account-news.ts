import { createHash } from 'node:crypto';

import {
  accountNews,
  AccountNewsError,
  announceNews,
  listStoreGames,
  newsAudience,
  type AccountNews,
  type AccountNewsProblem,
  type NewsSubject,
} from '@sp/db';
import { earliestTermsStart, letterLine, letterText } from '@sp/domain';
import { policyNotice, transferNotice, type Notice } from '@sp/emails';
import type postgres from 'postgres';
import { z } from 'zod';

import { newsDay } from '../chrome/news-copy';
import { parse, plainText, webConsoleDeps, withConsole, type ConsoleDeps } from './console';
import { webOurHosts, webPublicOrigin } from './env';
import { errorResponse } from './http';
import { legalText } from './legal';
import { readWords, TERMS_WORDS_MAX, type TermsText } from './terms-notice';

/**
 * What everybody with an account hears at least 30 days before it starts (M2.42; plan 14.2 Messages): a
 * new version of the Privacy Policy (25.2), and a game that moves to another company (Buyer Terms
 * 24.4, Game Licence 15.6). As with new Creator Terms, a founder reads the email as everybody gets it
 * and announces exactly that (`announceNews` in `@sp/db`); the worker then sends it.
 */

export type PolicyStand =
  | { state: 'draft'; version: string }
  /** It starts within 30 days, or has started: too late to tell people in time. */
  | { state: 'late'; version: string; startsOn: string }
  | { state: 'ready'; version: string; startsOn: string; people: number }
  | { state: 'small_fix'; version: string; startsOn: string }
  | {
      state: 'announced';
      version: string;
      startsOn: string;
      told: number;
      left: number;
      /** The first day in the text today: it can be edited after the announcement. */
      textStartsOn: string | null;
    };

/** Where the version of the policy on the site stands with everybody who has an account. */
export function policyStand(
  { version, status, effective }: TermsText,
  { news, people }: { news: readonly AccountNews[]; people: number },
  now: Date,
): PolicyStand {
  const announced = news.find((one) => one.version === version);
  if (announced) {
    const { startsOn, told, left, smallFix } = announced;
    if (smallFix) return { state: 'small_fix', version, startsOn };
    return { state: 'announced', version, startsOn, told, left, textStartsOn: effective };
  }
  if (status === 'draft' || effective === null) return { state: 'draft', version };
  return effective >= earliestTermsStart('usual', now)
    ? { state: 'ready', version, startsOn: effective, people }
    : { state: 'late', version, startsOn: effective };
}

export async function policyNews(
  sql: postgres.Sql,
  now: Date,
  text: TermsText = legalText('privacy'),
): Promise<{ stand: PolicyStand; news: AccountNews[] }> {
  const subject = { about: 'privacy', version: text.version } as const;
  const [news, people] = await Promise.all([
    accountNews(sql, 'privacy'),
    newsAudience(sql, subject, now),
  ]);
  return { stand: policyStand(text, { news, people }, now), news };
}

export interface NewsProblem {
  field: string;
  says: string;
}

/** What `check` answers with. */
export interface ShownNews {
  subject: string;
  body: string;
  /** How many people get it. */
  people: number;
  /** What the founder should look at once more, in words. */
  doubts: string[];
  /** Stands for exactly this email when it is announced. */
  seen: string;
}

export interface AccountNewsDeps extends ConsoleDeps {
  /** The Privacy Policy on the site. */
  policy: () => TermsText;
  /** The games that can move, by slug, with their names. */
  games: () => Promise<ReadonlyMap<string, string>>;
}

const webDeps = (): AccountNewsDeps => {
  const deps = webConsoleDeps();
  return {
    ...deps,
    policy: () => legalText('privacy'),
    games: async () =>
      new Map((await listStoreGames(deps.sql)).map(({ slug, title }) => [slug, title])),
  };
};

const REFUSED: Readonly<Record<AccountNewsProblem, { status: number; message: string }>> = {
  announced: {
    status: 409,
    message: 'Another founder announced this already. Reload to see what they wrote.',
  },
  too_soon: { status: 422, message: 'That is too soon: people hear about it 30 days before.' },
  nobody: { status: 422, message: 'There’s nobody to tell.' },
  unknown_game: { status: 404, message: 'There is no such game.' },
};

/** What was typed, read: what it is about, when it starts and the email, or what is wrong. */
type Reading =
  | { ok: true; news: NewsSubject; startsOn: string; notice: Notice<'terms'>; doubts: string[] }
  | { ok: false; status: number; code: string; message: string; problems?: NewsProblem[] };

const words = z.string().max(TERMS_WORDS_MAX).transform(letterText);
const policyFields = { whatIsNew: words, why: words };
const transferFields = {
  game: z.string().max(50),
  company: z.string().max(200).transform(letterLine),
  startsOn: z.string().max(20),
  words,
};

const CANNOT = 'It can’t go out like this.';
const wrong = (problems: NewsProblem[]): Reading => ({
  ...{ ok: false, status: 422, code: 'refused', message: CANNOT, problems },
});

/** A day as a date field gives it, if there is such a day. */
const isDay = (day: string): boolean =>
  /^\d{4}-\d{2}-\d{2}$/.test(day) && new Date(`${day}T00:00:00Z`).toJSON()?.slice(0, 10) === day;

/** Says why a day is too soon. */
const tooSoon = (now: Date): string =>
  `Too soon: announced today, it can start on ${newsDay(earliestTermsStart('usual', now))} at the earliest.`;

function readPolicy(
  { policy }: AccountNewsDeps,
  typed: { whatIsNew: string; why: string },
  now: Date,
): Reading {
  const { version, status, effective } = policy();
  if (status === 'draft' || effective === null) {
    const message = 'The text on the site is a draft. It can be announced once it’s final.';
    return { ok: false, status: 409, code: 'draft', message };
  }
  if (effective < earliestTermsStart('usual', now)) {
    return { ok: false, status: 422, code: 'too_soon', message: tooSoon(now) };
  }
  const { problems, doubts } = readWords(typed, webOurHosts());
  if (problems.length > 0) return wrong(problems);
  const startsOn = new Date(`${effective}T00:00:00Z`);
  return {
    ...{ ok: true, news: { about: 'privacy', version }, startsOn: effective, doubts },
    notice: policyNotice({ ...typed, startsOn, origin: webPublicOrigin() }),
  };
}

async function readTransfer(
  { games }: AccountNewsDeps,
  typed: { game: string; company: string; startsOn: string; words: string },
  now: Date,
): Promise<Reading> {
  const { game: slug, startsOn: day, ...texts } = typed;
  const game = (await games()).get(slug);
  const { problems, doubts } = readWords(texts, webOurHosts(), ['words']);
  const all: NewsProblem[] = [
    ...(game ? [] : [{ field: 'game', says: 'Pick a game' }]),
    ...problems.filter(({ field }) => field === 'company'),
    ...(!isDay(day)
      ? [{ field: 'startsOn', says: 'Pick a day' }]
      : day < earliestTermsStart('usual', now)
        ? [{ field: 'startsOn', says: tooSoon(now) }]
        : []),
    ...problems.filter(({ field }) => field === 'words'),
  ];
  if (!game || all.length > 0) return wrong(all);
  const startsOn = new Date(`${day}T00:00:00Z`);
  return {
    ...{ ok: true, news: { about: 'transfer', game: slug }, startsOn: day, doubts },
    notice: transferNotice({ ...texts, game, startsOn, origin: webPublicOrigin() }),
  };
}

export function accountNewsRoutes(getDeps: () => AccountNewsDeps = webDeps) {
  const answer = (body: object, status = 200) =>
    Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
  const now = (deps: AccountNewsDeps) => (deps.clock ?? (() => new Date()))();
  const refusal = (request: Request, error: unknown): Response => {
    if (!(error instanceof AccountNewsError)) throw error;
    const { status, message } = REFUSED[error.code];
    return errorResponse(request, status, error.code, message);
  };

  /** The email as it would go out now, with whom it is for, or why it cannot. */
  const look = async (request: Request, deps: AccountNewsDeps, reading: Reading, at: Date) => {
    if (!reading.ok) {
      const { status, code, message, problems } = reading;
      if (!problems) return errorResponse(request, status, code, message);
      return answer({ error: { code, message, problems } }, status);
    }
    const { news, startsOn, notice, doubts } = reading;
    const people = await newsAudience(deps.sql, news, at);
    if (people === 0) return refusal(request, new AccountNewsError('nobody', ''));
    const { subject, body } = notice;
    const seen = createHash('sha256')
      .update(JSON.stringify([news, startsOn, subject, body]))
      .digest('base64url');
    return { reading, shown: { subject, body, people, doubts, seen } satisfies ShownNews };
  };

  /** `check` and `announce` for something that is read from these fields. */
  const pair = <T extends object>(
    fields: z.ZodRawShape,
    read: (deps: AccountNewsDeps, typed: T, now: Date) => Reading | Promise<Reading>,
  ) => ({
    /** POST the fields: the email as everybody would get it. It tells nobody and changes nothing. */
    check: (request: Request): Promise<Response> =>
      withConsole<object>(async () => {
        const deps = getDeps();
        const body = await parse(request, z.strictObject(fields));
        if (!body.ok) return body.response;
        const at = now(deps);
        const found = await look(request, deps, await read(deps, body.value as T, at), at);
        return found instanceof Response ? found : answer(found.shown);
      }, getDeps)(request, {}),

    /**
     * POST the fields with `seen` and `reason`: announces the email that the founder looked at last,
     * audited. Nothing takes it back.
     */
    announce: (request: Request): Promise<Response> =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        const body = await parse(
          request,
          z.strictObject({ ...fields, seen: z.string().max(100), reason: plainText(500) }),
        );
        if (!body.ok) return body.response;
        const { seen, reason, ...typed } = body.value as { seen: string; reason: string } & T;
        const at = now(deps);
        const found = await look(request, deps, await read(deps, typed as unknown as T, at), at);
        if (found instanceof Response) return found;
        const { reading, shown } = found;
        if (shown.seen !== seen) {
          const says = 'This email isn’t the one you looked at. Close this and look again.';
          return errorResponse(request, 409, 'notice_changed', says);
        }
        const { subject, body: said } = shown;
        const { news, startsOn } = reading;
        const by = { founderId: founder.userId, reason, now: at };
        try {
          const told = { ...news, startsOn, words: { subject, body: said } };
          return answer({ people: await announceNews(deps.sql, told, by) });
        } catch (error) {
          return refusal(request, error);
        }
      }, getDeps)(request, {}),
  });

  return {
    policy: pair(policyFields, readPolicy),
    transfer: pair(transferFields, readTransfer),
    /** POST `{ reason }`: writes down that the version on the site is a small fix, of which nobody hears. */
    smallFix: (request: Request): Promise<Response> =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        const body = await parse(request, z.strictObject({ reason: plainText(500) }));
        if (!body.ok) return body.response;
        const { version, status, effective } = deps.policy();
        if (status === 'draft' || effective === null) {
          return errorResponse(request, 409, 'draft', 'The text on the site is a draft.');
        }
        const by = { founderId: founder.userId, reason: body.value.reason, now: now(deps) };
        const news = { about: 'privacy', version, startsOn: effective, words: null } as const;
        try {
          await announceNews(deps.sql, news, by);
          return answer({});
        } catch (error) {
          return refusal(request, error);
        }
      }, getDeps)(request, {}),
  };
}
