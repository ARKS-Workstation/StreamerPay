import { ASSISTANT, MAX_ACTIVE_DEVICES } from '@sp/config';
import {
  accountEmail,
  askAssistant,
  assistantCost,
  assistantGames,
  assistantOrders,
  assistantRefund,
  endAssistantQuestion,
  type AssistantEnd,
  type AssistantGame,
  type AssistantTalk,
  type RateLimiter,
  type SessionStore,
  type SwitchReader,
} from '@sp/db';
import {
  ACCOUNT_PATH,
  ACTIVATE_PATH,
  LIBRARY_PATH,
  normalizeEmail,
  readableText,
  type AssistantFlow,
  type HandOverReason,
  type Keyring,
  type Logger,
} from '@sp/domain';
import {
  helpAssistant,
  type AssistantLookups,
  type AssistantReply,
  type HelpAssistant,
  type HelpSection,
} from '@sp/integrations';
import { formatDate, type DateContext } from '@sp/ui/format';
import type postgres from 'postgres';
import { z } from 'zod';

import { webClaude } from './claude';
import { requestClientIp } from './client-ip';
import { webRateLimiter, webSessionStore, webSql, webSwitches } from './db';
import { helpPages, helpPath, helpValues, plainLines, REQUIREMENTS_SLOT } from './help';
import { errorResponse, readJsonBody } from './http';
import { requestLogger } from './log';
import { CONTACT_PATH, contactPath } from './paths';
import { readerDateContext, readerTimeZone } from './reader';
import { webSealing } from './sealing';
import { currentSession } from './session';
import { SHOWS } from './support';

/**
 * The AI support assistant (plan 14.1, T66, design 7.3 Help pages; task M2.29): what it knows, what
 * it may look up, and the route that takes a question. Whose orders it reads is decided here, by the
 * session, and by nothing that is written in the conversation.
 */

/** Everything the help pages say, section by section, with the figures of today. */
export function assistantSections(): HelpSection[] {
  const values = new Map(helpValues());
  // The table is each game's own, and may change on any day.
  values.set(REQUIREMENTS_SLOT, '(Here the page has a table of what each game needs. You do not.)');
  return helpPages().flatMap((page) =>
    page.sections.map((section) => ({
      id: `${page.name}#${section.id}`,
      page: page.title,
      title: section.title,
      text: section.blocks.flatMap((block) => plainLines(block, values)).join('\n'),
    })),
  );
}

let assistant: HelpAssistant | null | undefined;

/** The assistant with the help pages in its head; null without a Claude key. */
function webAssistant(): HelpAssistant | null {
  if (assistant === undefined) {
    const claude = webClaude();
    assistant = claude && helpAssistant(claude, assistantSections());
  }
  return assistant;
}

/** Whether it answers at all: it has a key, and no founder has paused it. */
export const assistantOpen = async (
  has: boolean = webAssistant() !== null,
  switches: () => SwitchReader = webSwitches,
): Promise<boolean> => has && !(await switches().isPaused('assistant'));

// ---------------------------------------------------------------------------------------------
// What the page shows
// ---------------------------------------------------------------------------------------------

export interface AssistantAnswerView {
  text: string;
  /** Where on the help pages it is from. */
  sources: { page: string; title: string; href: string }[];
  /** Where they can do it themselves. */
  flow: { label: string; href: string } | null;
}

export interface AssistantTurnView {
  question: string;
  /** Null while it waits, and when a person answers. */
  answer: AssistantAnswerView | null;
  /** Why a person answers, in a sentence or two. */
  person: string | null;
}

/** A conversation as the page shows it. */
export interface AssistantView {
  thread: string;
  turns: AssistantTurnView[];
  /** The support form, with the conversation in it. */
  form: string;
}

const FLOWS: Readonly<Record<AssistantFlow, { label: string; href: string }>> = {
  library: { label: 'Open your library', href: LIBRARY_PATH },
  refund: { label: 'Open your library', href: LIBRARY_PATH },
  devices: { label: 'Open your library', href: LIBRARY_PATH },
  activate: { label: 'Approve a device', href: ACTIVATE_PATH },
  account: { label: 'Open your account', href: ACCOUNT_PATH },
  not_working: { label: 'Tell us what goes wrong', href: contactPath('not_working') },
};

const PERSON: Readonly<Record<HandOverReason, string>> = {
  person: 'A person answers you by email.',
  not_covered: 'Our help pages don’t say. A person can tell you.',
  unsure: 'The assistant isn’t sure about this one. A person can help.',
  upset: 'A person should look at this.',
  law: 'A person answers questions about the law.',
  safety:
    'If somebody is unwell or in danger, get help where you are first. A person here reads what you write, but not right away.',
  child: 'A person answers when it’s about a child.',
  security:
    'A person has to look at this. If it’s a payment you didn’t make, tell your bank as well.',
  limit: 'The assistant has answered all it can for today. A person takes it from here.',
  no_answer: 'The assistant can’t answer right now. A person can.',
  unchecked: 'The assistant isn’t sure about this one. A person can help.',
};

export function assistantView(talk: AssistantTalk): AssistantView {
  const pages = new Map(
    helpPages().flatMap((page) =>
      page.sections.map((section) => [
        `${page.name}#${section.id}`,
        { page: page.title, title: section.title, href: helpPath(page.name, section.id) },
      ]),
    ),
  );
  return {
    thread: talk.threadId,
    form: `${CONTACT_PATH}?${new URLSearchParams({ chat: talk.threadId })}`,
    turns: talk.turns.map((turn) => {
      const question = turn.question ?? '';
      if (turn.state === 'waiting') return { question, answer: null, person: null };
      if (turn.state === 'handed_over') {
        return { question, answer: null, person: PERSON[turn.reason] };
      }
      const flow = turn.flow && FLOWS[turn.flow];
      return {
        question,
        answer: {
          text: turn.answer ?? '',
          sources: turn.sections.flatMap((id) => pages.get(id) ?? []),
          flow: flow ?? null,
        },
        person: null,
      };
    }),
  };
}

// ---------------------------------------------------------------------------------------------
// What it may look up
// ---------------------------------------------------------------------------------------------

/** An order as the model reads it: its number is its place in the list. */
export interface ToldOrder {
  order: number;
  game: string;
  day: string;
  days_ago: number;
  state: string;
}

/** A game that somebody has, as the model reads it. */
export interface ToldGame {
  game: string;
  copy: string;
  state: 'works' | 'on hold';
  active_on: string;
}

const COPIES: Readonly<Record<AssistantGame['kind'], string>> = {
  purchase: 'bought',
  creator: 'free creator copy',
  playtest: 'playtest build',
  review: 'free review copy',
};

/**
 * The lookups for one question of one person. Orders go by their place in the list. `timeZone` is null
 * when their browser never said where their days end.
 */
export function assistantLookups(
  sql: postgres.Sql,
  userId: string,
  { dates, timeZone, now }: { dates: DateContext; timeZone: string | null; now: Date },
): { lookups: AssistantLookups; orderId: (place: number | null) => Promise<string | null> } {
  let list: ReturnType<typeof assistantOrders> | undefined;
  const orders = () => (list ??= assistantOrders(sql, userId, now));
  return {
    lookups: {
      orders: async () => {
        const theirs = await orders();
        const said = theirs.map(({ game, at, state }, i): ToldOrder => ({
          ...{ order: i + 1, game, day: formatDate(at, dates) },
          ...{ days_ago: Math.floor((now.getTime() - at.getTime()) / 86_400_000), state },
        }));
        return { refunded: theirs.some((order) => order.refunded), said };
      },
      games: async () =>
        (await assistantGames(sql, userId)).map(({ game, kind, onHold, devices }): ToldGame => ({
          ...{ game, copy: COPIES[kind], state: onHold ? 'on hold' : 'works' },
          active_on: `${devices} of ${MAX_ACTIVE_DEVICES} devices`,
        })),
      refund: async (place) => {
        const order = (await orders())[place - 1];
        if (!order) return { refundable: false, said: { order: place, rules: 'No such order.' } };
        const asking = { userId, orderId: order.id, timeZone };
        const { refundable, said } = await assistantRefund(sql, asking, now);
        return { refundable, said: { order: place, game: order.game, rules: said } };
      },
    },
    orderId: async (place) => (place ? ((await orders())[place - 1]?.id ?? null) : null),
  };
}

// ---------------------------------------------------------------------------------------------
// The route
// ---------------------------------------------------------------------------------------------

export interface AssistantDeps {
  sql: postgres.Sql;
  sessions: SessionStore;
  limiter: RateLimiter;
  /** Seals what is said. */
  sealing: Keyring;
  /** Null without a Claude key. */
  assistant: HelpAssistant | null;
  switches: () => SwitchReader;
  clientIp: (headers: Headers) => string | null;
  dates: () => Promise<DateContext>;
  /** Where the reader's days end; null when their browser never said. */
  timeZone: () => Promise<string | null>;
  clock?: () => Date;
  logger?: Logger;
  /** How long an answer may take. */
  timeoutMs?: number;
}

const webDeps = (): AssistantDeps => ({
  sql: webSql(),
  sessions: webSessionStore(),
  limiter: webRateLimiter(),
  sealing: webSealing(),
  assistant: webAssistant(),
  switches: webSwitches,
  clientIp: requestClientIp,
  dates: readerDateContext,
  timeZone: readerTimeZone,
});

const question = z.strictObject({
  key: z.uuid(),
  thread: z.uuid().nullable(),
  question: z.string().max(ASSISTANT.questionMax + 200),
});

const BODY_MAX = 4 * (ASSISTANT.questionMax + 200) + 500;

/**
 * POST `{ key, thread, question }`: answers with the whole conversation (`AssistantView`). The same
 * key again is the same question: the page asks once more when it lost the answer, or while the last
 * turn waits. Whatever keeps the assistant from answering is in there too, as a turn for a person.
 */
export function assistantRoute(getDeps: () => AssistantDeps = webDeps) {
  return async (request: Request): Promise<Response> => {
    const deps = getDeps();
    const { sql, sealing, assistant: model } = deps;
    const now = deps.clock ?? (() => new Date());
    const refuse = (status: number, code: string, words: string) =>
      errorResponse(request, status, code, words);

    const body = await readJsonBody(request, BODY_MAX);
    if (!body.ok) return body.response;
    const parsed = question.safeParse(body.value);
    if (!parsed.success) return refuse(400, 'invalid_request', 'The request is malformed.');
    const session = await currentSession(request.headers, deps.sessions);
    if (!session) return refuse(401, 'signed_out', 'Sign in to ask.');
    const text = readableText(parsed.data.question).trim();
    if (!SHOWS.test(text)) return refuse(422, 'no_text', 'Type a question first.');
    if (text.length > ASSISTANT.questionMax) {
      return refuse(422, 'too_long', `Keep it under ${ASSISTANT.questionMax} characters.`);
    }
    if (!model || !(await assistantOpen(true, deps.switches))) {
      return refuse(503, 'closed', 'The assistant can’t answer right now.');
    }
    const { userId } = session;
    const subject = { ip: deps.clientIp(request.headers), account: userId };
    const limit = await deps.limiter.check('assistant.ask', subject, now());
    if (!limit.allowed) return refuse(429, 'rate_limited', 'Wait a minute, then ask again.');

    const { key, thread: threadId } = parsed.data;
    const asked = await askAssistant(sql, sealing, { userId, threadId, key, text }, now());
    if (asked.status === 'refused') return refuse(409, 'over', 'This conversation has ended.');
    const view = (talk: AssistantTalk) =>
      Response.json(assistantView(talk), { headers: { 'Cache-Control': 'no-store' } });
    if (asked.status === 'ended') return view(asked.talk);
    const { questionId, talk } = asked;
    const end = async (how: Parameters<typeof endAssistantQuestion>[3]) =>
      view((await endAssistantQuestion(sql, sealing, questionId, how)) ?? talk);

    // The other limits go by the account, and a new one is made in a minute.
    const email = await accountEmail(sql, userId);
    const person = { ip: null, account: email && normalizeEmail(email) };
    if (!(await deps.limiter.check('assistant.day', person, now())).allowed) {
      return end({ reason: 'limit', requests: 0, cost: 0n, now: now() });
    }

    const log = requestLogger(request.headers, deps.logger);
    let [cost, requests] = [0n, 0];
    const [dates, timeZone] = await Promise.all([deps.dates(), deps.timeZone()]);
    const { lookups, orderId } = assistantLookups(sql, userId, { dates, timeZone, now: now() });
    const reply = await model
      .answer(turnsOf(talk), lookups, {
        signal: AbortSignal.timeout(deps.timeoutMs ?? ASSISTANT.seconds * 1000),
        used: (usage) => {
          cost += assistantCost(usage);
          requests += 1;
        },
      })
      .catch((error: unknown): AssistantReply => {
        // The person gets the form all the same.
        log.error({ err: error, event: 'assistant.failed' }, 'the assistant failed');
        const nothing = { topic: null, order: null, problems: [], model: null };
        return { status: 'handed_over', reason: 'no_answer', ...nothing };
      });
    const came: AssistantEnd & { atLeast?: boolean } =
      reply.status === 'answered'
        ? { answer: reply.text, sections: reply.sections, flow: reply.flow }
        : {
            ...{ reason: reply.reason, topic: reply.topic, atLeast: reply.givenUp ?? false },
            orderId: await orderId(reply.order).catch(() => null),
          };
    // How it went, and never a word of it.
    log.info(
      {
        ...{ event: 'assistant.answered', outcome: reply.status, thread: talk.threadId },
        ...(reply.status === 'handed_over'
          ? { reason: reply.reason, problems: reply.problems }
          : { sections: reply.sections, flow: reply.flow }),
        ...{ requests, cost_microcents: Number(cost) },
      },
      'question to the assistant',
    );
    return end({ ...came, requests, cost, now: now() });
  };
}

/** The conversation as the model gets it: what was asked, and what was answered. */
const turnsOf = ({ turns }: AssistantTalk) =>
  turns.flatMap((turn) => [
    ...(turn.question ? [{ by: 'person' as const, text: turn.question }] : []),
    ...(turn.state === 'answered' && turn.answer
      ? [{ by: 'assistant' as const, text: turn.answer }]
      : []),
  ]);
