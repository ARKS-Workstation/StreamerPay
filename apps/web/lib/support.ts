import { SUPPORT_DAYS } from '@sp/config';
import {
  accountEmail,
  assistantTalk,
  sendSupportRequest,
  supportGames,
  type RateLimiter,
  type SessionStore,
  type SupportGame,
} from '@sp/db';
import {
  isSupportTopic,
  maskEmail,
  readableText,
  SUPPORT_MESSAGE_MAX,
  SUPPORT_TOPIC_NAMES,
  SUPPORT_TOPICS,
  type Keyring,
  type Logger,
  type SupportTopic,
} from '@sp/domain';
import { formatDate, formatMoney, type DateContext } from '@sp/ui/format';
import type postgres from 'postgres';
import { z } from 'zod';

import { requestClientIp } from './client-ip';
import { webRateLimiter, webSessionStore, webSql } from './db';
import { byScript, errorResponse, goTo, readFormBody, readJsonBody } from './http';
import { requestLogger } from './log';
import { CONTACT_PATH, contactPath } from './paths';
import { webSealing } from './sealing';
import { currentSession } from './session';

/**
 * Writing to support (plan 14.1, design 7.3 Contact support; task M2.28): what the form shows to
 * somebody who is signed in, and the route that takes what they write. A person reads it in the
 * founder queue and answers by email.
 */

/** The topic that an address names (`contactPath`); undefined for one that there is not. */
export function topicOf(path: readonly string[] | undefined): SupportTopic | null | undefined {
  if (!path || path.length === 0) return null;
  const [name = '', ...more] = path;
  const topic = name.replaceAll('-', '_');
  return more.length === 0 && !name.includes('_') && isSupportTopic(topic) ? topic : undefined;
}

/** A game that somebody can pick, as the form shows it. */
export interface GameChoice {
  value: string;
  /** "Horror game, bought Mar 2, 2027 for $29.99". */
  label: string;
  /** What goes along with it, in a sentence. */
  attached: string;
}

/** Everything the form shows. */
export interface ContactView {
  /** For this one message: the form sends it back, so that a press too many sends nothing more. */
  key: string;
  topic: SupportTopic | null;
  /** The conversation with the assistant that led here, which goes along, and what was asked last. */
  chat: { id: string; text: string } | null;
  topics: readonly { value: SupportTopic; label: string }[];
  games: readonly GameChoice[];
  /** The game that was picked before the form opened, or the only one there is. */
  about: string | null;
  /** Where the answer goes, as much of it as may be seen on a stream. */
  answerTo: string;
  answerDays: number;
  maxLength: number;
  /** The reference of what the browser has just sent by itself. */
  sent: string | null;
  /** The browser sent it by itself and it was not taken: it has to be typed again. */
  again: boolean;
}

const COPIES: Readonly<Record<SupportGame['kind'], string>> = {
  purchase: 'bought',
  creator: 'creator copy',
  playtest: 'playtest build',
  review: 'review copy',
};

const many = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

/** What the box sends along for a game. The same is said to a founder (`copyDetailSections`). */
function attached({ devices, crashLogs }: Pick<SupportGame, 'devices' | 'crashLogs'>): string {
  const computers = `the name and system of ${many(devices, 'computer')} and when each was last online`;
  if (crashLogs > 0) return `That’s ${many(crashLogs, 'crash log')}, and ${computers}.`;
  if (devices > 0) return `The game has sent us no crash log yet, so that’s ${computers}.`;
  return 'There’s nothing yet: the game was never activated, and has sent us no crash log.';
}

export function gameChoice(game: SupportGame, dates: DateContext): GameChoice {
  const day = formatDate(game.at, dates);
  const how =
    game.totalCents === null
      ? `${COPIES[game.kind]} from ${day}`
      : `${COPIES[game.kind]} ${day} for ${formatMoney(game.totalCents)}`;
  return { value: game.about, label: `${game.game}, ${how}`, attached: attached(game) };
}

/** What the form shows to somebody who is signed in. */
export async function contactView(
  { sql, sealing }: { sql: postgres.Sql; sealing: Keyring },
  userId: string,
  asked: {
    topic: SupportTopic | null;
    about?: string;
    /** Their conversation with the assistant. */
    chat?: string;
    sent?: string;
    again?: boolean;
  },
  dates: DateContext,
): Promise<ContactView> {
  const [email, games, talk] = await Promise.all([
    accountEmail(sql, userId),
    supportGames(sql, userId),
    asked.chat ? assistantTalk(sql, sealing, { userId, threadId: asked.chat }) : null,
  ]);
  const only = games.length === 1 ? games[0] : undefined;
  const picked = games.find(({ about }) => about === (asked.about ?? talk?.about)) ?? only;
  // What no answer came to, or the last they asked.
  const unanswered = talk?.turns.filter(({ state }) => state !== 'answered') ?? [];
  const open = unanswered.length > 0 ? unanswered : (talk?.turns.slice(-1) ?? []);
  return {
    key: crypto.randomUUID(),
    topic: asked.topic ?? talk?.topic ?? null,
    chat: talk && { id: talk.threadId, text: open.map((t) => t.question ?? '').join('\n\n') },
    topics: SUPPORT_TOPICS.map((value) => ({ value, label: SUPPORT_TOPIC_NAMES[value] })),
    games: games.map((game) => gameChoice(game, dates)),
    about: picked?.about ?? null,
    answerTo: email ? maskEmail(email) : 'the address of your account',
    answerDays: SUPPORT_DAYS.answer,
    maxLength: SUPPORT_MESSAGE_MAX,
    sent: asked.sent && /^[0-9A-Z]{6}$/.test(asked.sent) ? asked.sent : null,
    again: asked.again ?? false,
  };
}

export interface SupportDeps {
  sql: postgres.Sql;
  sessions: SessionStore;
  limiter: RateLimiter;
  /** Seals what somebody writes. */
  sealing: Keyring;
  clientIp: (headers: Headers) => string | null;
  clock?: () => Date;
  logger?: Logger;
}

const webDeps = (): SupportDeps => ({
  sql: webSql(),
  sessions: webSessionStore(),
  limiter: webRateLimiter(),
  sealing: webSealing(),
  clientIp: requestClientIp,
});

const message = z.strictObject({
  key: z.uuid(),
  topic: z.enum(SUPPORT_TOPICS),
  about: z.uuid().nullable(),
  // A little over what the field takes: what is cut is spaces and line breaks.
  text: z.string().max(SUPPORT_MESSAGE_MAX + 1_000),
  details: z.boolean(),
  /** The conversation with the assistant that it goes on. */
  chat: z.uuid().nullish(),
});

/** Something that can be seen. */
export const SHOWS = /[^\s\p{Default_Ignorable_Code_Point}]/u;

/** Four bytes a character at the most, and the rest of the form. */
const BODY_MAX = 4 * (SUPPORT_MESSAGE_MAX + 1_000) + 2_000;

/** The form as the browser sends it by itself: every field is text, and a box may be missing. */
const fields = (form: URLSearchParams) => ({
  key: form.get('key'),
  topic: form.get('topic'),
  about: form.get('about') || null,
  text: form.get('text'),
  details: form.get('details') === 'on',
  chat: form.get('chat') || null,
});

/**
 * POST `{ key, topic, about, text, details, chat }`: starts a conversation that waits for a founder, and
 * says what it is called. The browser can send the form by itself too, before the page's script
 * runs, and then gets the page back.
 */
export function supportRoute(getDeps: () => SupportDeps = webDeps) {
  return async (request: Request): Promise<Response> => {
    const deps = getDeps();
    const now = (deps.clock ?? (() => new Date()))();
    const script = byScript(request);
    const body = script
      ? await readJsonBody(request, BODY_MAX)
      : await readFormBody(request, 3 * BODY_MAX);
    if (!body.ok) return body.response;
    const typed = body.value instanceof URLSearchParams ? fields(body.value) : body.value;
    const parsed = message.safeParse(typed);
    const refuse = (
      status: number,
      code: string,
      words: string,
      headers: Record<string, string> = {},
    ): Response => {
      if (script) return errorResponse(request, status, code, words, headers);
      const topic = parsed.success ? parsed.data.topic : null;
      return goTo(`${contactPath(topic)}?again=1`);
    };

    const session = await currentSession(request.headers, deps.sessions);
    if (!session) return refuse(401, 'signed_out', 'You’re signed out.');
    if (!parsed.success) return refuse(400, 'invalid_request', 'The request is malformed.');
    const { key, topic, about, details, chat = null } = parsed.data;
    const text = readableText(parsed.data.text).trim();
    if (!SHOWS.test(text)) return refuse(422, 'no_text', 'Write your message first.');
    if (text.length > SUPPORT_MESSAGE_MAX) {
      return refuse(422, 'too_long', `Keep it under ${SUPPORT_MESSAGE_MAX} characters.`);
    }
    const subject = { ip: deps.clientIp(request.headers), account: session.userId };
    const limit = await deps.limiter.check('support.send', subject, now);
    if (!limit.allowed) {
      return refuse(
        429,
        'rate_limited',
        'You’ve written to us many times today. We answer those first, so try again tomorrow.',
        { 'Retry-After': String(limit.retryAfterSeconds) },
      );
    }
    const sent = await sendSupportRequest(
      deps.sql,
      deps.sealing,
      {
        ...{ userId: session.userId, topic, about, text, key, chat },
        withDetails: details && !!about,
      },
      now,
    );
    // What it is about, and never a word of it.
    requestLogger(request.headers, deps.logger).info(
      {
        event: 'support.sent',
        outcome: sent.status,
        ...(sent.status === 'sent' ? { thread: sent.threadId, topic, details } : {}),
      },
      'message to support',
    );
    if (sent.status === 'refused') {
      return refuse(
        409,
        'unknown_game',
        'That game isn’t on your account any more. Reload the page and pick again.',
      );
    }
    if (!script) return goTo(`${CONTACT_PATH}?${new URLSearchParams({ sent: sent.reference })}`);
    return Response.json(
      { reference: sent.reference },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  };
}
