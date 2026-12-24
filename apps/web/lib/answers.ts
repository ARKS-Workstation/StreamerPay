import {
  AnswerBankError,
  approveBankAnswer,
  retireBankAnswer,
  saveBankDraft,
  type BankAnswer,
} from '@sp/db';
import { ANSWER_TOPICS, letterLine, letterText, type AnswerTopic } from '@sp/domain';
import {
  checkDraft,
  slotsIn,
  termSlotValues,
  type DraftProblem,
  type SlotValues,
} from '@sp/emails';
import { z } from 'zod';

import { parse, plainText, webConsoleDeps, withConsole, type ConsoleDeps } from './console';
import { webOurHosts } from './env';
import { errorResponse } from './http';

/**
 * The console's answer bank (plan 11.3, P22): how its entries read, and the routes with which a
 * founder writes, approves and retires them. The model drafts answers from the approved ones alone,
 * so one is approved only once the draft check (11.5) finds nothing in it: a draft made from it
 * would be refused for the same reason. Every change is audited (`@sp/db`).
 */

/** The longest question and answer that the bank holds (migration 0063). */
export const BANK_QUESTION_MAX = 200;
export const BANK_ANSWER_MAX = 2_000;

/** What the check finds in an entry; only links to our own hosts may be in it. */
export function answerProblems(
  entry: Pick<BankAnswer, 'question' | 'answer'>,
  ourHosts: readonly string[] = webOurHosts(),
): DraftProblem[] {
  const options = { ourHosts };
  return [...checkDraft(entry.question, options), ...checkDraft(entry.answer, options)];
}

/** A piece of an answer: its own words, or what a slot fills with, by the slot's name. */
export type AnswerPart = { text: string } | { slot: string; value: string | null };

/** An answer with the terms in force in its slots; one about the person has no value here. */
export function answerParts(
  answer: string,
  values: SlotValues = termSlotValues(),
): readonly AnswerPart[] {
  const known = new Set(slotsIn(answer));
  return answer
    .split(/(\{\{[^{}]*\}\})/)
    .filter((piece) => piece !== '')
    .map((piece) => {
      const slot = /^\{\{\s*([^{}]*?)\s*\}\}$/.exec(piece)?.[1];
      return slot !== undefined && known.has(slot)
        ? { slot, value: (Object.hasOwn(values, slot) ? values[slot] : null) ?? null }
        : { text: piece };
    });
}

/** A topic of the bank with its entries: those in use and their next wording, then the rest. */
export interface BankTopic {
  topic: AnswerTopic;
  answers: BankAnswer[];
}

/**
 * What is in use or being written, by topic, and what is out of use, the newest first. Within a
 * topic the entries keep the order they come in (`bankAnswers`), and new wording stands under the
 * answer that it replaces.
 */
export function bankByTopic(all: readonly BankAnswer[]): {
  topics: BankTopic[];
  retired: BankAnswer[];
} {
  const live = all.filter(({ status }) => status !== 'retired');
  const rewordings = (id: string) => live.filter(({ replaces }) => replaces === id);
  const first = live.filter(({ replaces }) => !live.some(({ id }) => id === replaces));
  return {
    topics: ANSWER_TOPICS.map((topic) => ({
      topic,
      answers: first
        .filter((entry) => entry.topic === topic)
        .flatMap((entry) => [entry, ...rewordings(entry.id)]),
    })).filter(({ answers }) => answers.length > 0),
    retired: all
      .filter(({ status }) => status === 'retired')
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
  };
}

/** What a founder may say about a change; most of the time there is nothing to say. */
const note = plainText(500).optional();

const wording = {
  topic: z.enum(ANSWER_TOPICS),
  question: z
    .string()
    .max(1_000)
    .transform(letterLine)
    .pipe(z.string().min(1).max(BANK_QUESTION_MAX)),
  answer: z
    .string()
    .max(2 * BANK_ANSWER_MAX)
    .transform(letterText)
    .pipe(z.string().min(1).max(BANK_ANSWER_MAX)),
};

export function answerRoutes(getDeps: () => ConsoleDeps = webConsoleDeps) {
  const now = (deps: ConsoleDeps) => (deps.clock ?? (() => new Date()))();
  const change = async (request: Request, make: () => Promise<BankAnswer>) => {
    try {
      const { id, status } = await make();
      return Response.json({ id, status }, { headers: { 'Cache-Control': 'no-store' } });
    } catch (error) {
      if (!(error instanceof AnswerBankError)) throw error;
      return errorResponse(
        request,
        error.code === 'not_found' ? 404 : 409,
        error.code,
        error.message,
      );
    }
  };

  return {
    /**
     * POST `{ id?, replaces?, topic, question, answer, reason? }`: a draft's new wording (`id`), new
     * wording for an answer in use (`replaces`), or a new entry. A draft may fail the check; it is
     * then not approved.
     */
    save: (request: Request) =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        const body = await parse(
          request,
          z
            .strictObject({
              id: z.uuid().optional(),
              replaces: z.uuid().optional(),
              ...wording,
              reason: note,
            })
            .refine(({ id, replaces }) => !(id && replaces)),
        );
        if (!body.ok) return body.response;
        const { id, replaces, topic, question, answer, reason } = body.value;
        return change(request, () =>
          saveBankDraft(
            deps.sql,
            { ...(id ? { id } : {}), ...(replaces ? { replaces } : {}), topic, question, answer },
            { founderId: founder.userId, reason: reason ?? null, now: now(deps) },
          ),
        );
      }, getDeps)(request, {}),

    /**
     * POST `{ question, answer, reason? }`: approves a draft in the wording that the founder read,
     * which is what the check reads too.
     */
    approve: (request: Request, id: string) =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        const body = await parse(
          request,
          z.strictObject({
            question: z.string().max(2 * BANK_QUESTION_MAX),
            answer: z.string().max(2 * BANK_ANSWER_MAX),
            reason: note,
          }),
        );
        if (!body.ok) return body.response;
        const { question, answer, reason } = body.value;
        if (answerProblems({ question, answer }).length > 0) {
          return errorResponse(
            request,
            422,
            'draft_refused',
            'Fix what the check found before approving.',
          );
        }
        return change(request, () =>
          approveBankAnswer(
            deps.sql,
            id,
            { question, answer },
            { founderId: founder.userId, reason: reason ?? null, now: now(deps) },
          ),
        );
      }, getDeps)(request, {}),

    /** POST `{ reason? }`: takes an answer out of use, or throws a draft away. */
    retire: (request: Request, id: string) =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        const body = await parse(request, z.strictObject({ reason: note }));
        if (!body.ok) return body.response;
        return change(request, () =>
          retireBankAnswer(deps.sql, id, {
            founderId: founder.userId,
            reason: body.value.reason ?? null,
            now: now(deps),
          }),
        );
      }, getDeps)(request, {}),
  };
}
