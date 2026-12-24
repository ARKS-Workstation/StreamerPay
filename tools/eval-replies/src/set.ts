import type { LabelledReply } from '@sp/db';
import {
  CONFIDENCE,
  REPLY_CATEGORIES,
  REPLY_STAGES,
  REPLY_TOPICS,
  type ModelAnswer,
  type NoAnswerReason,
  type ReplyClassification,
} from '@sp/domain';
import { z } from 'zod';

/**
 * The two files of the eval, one JSON object a line. `replies.jsonl` holds replies that we made up,
 * each with the category it belongs in: nobody wrote them, and the channels in them do not exist.
 * `answers.jsonl` holds an answer to each, which `--mock` replays, so the harness runs without a key.
 * They were written by hand; `pnpm eval:replies --record` puts the model's own in their place.
 */

/** A reply of the set, with what a founder would have to notice in it beside its category. */
export interface SetReply extends LabelledReply {
  /** The channel links in it, as we keep them. */
  channels: readonly string[];
  /** Why only a founder may deal with it, whatever its category; null when code may. */
  founder: string | null;
}

/** An answer as it came, and the model that gave it: `by hand` for one of ours. */
export type RecordedAnswer = { id: string } & Pick<ModelAnswer<ReplyClassification>, 'model'> &
  ({ answer: ReplyClassification } | { unanswered: NoAnswerReason });

const text = z.string().min(1);

const setLine = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    category: z.enum(REPLY_CATEGORIES),
    stage: z.enum(REPLY_STAGES),
    subject: text,
    reply: text,
    channels: z.array(z.url()).default([]),
    founder: text.default(''),
  })
  .transform(({ reply, founder, ...line }): SetReply => ({
    ...line,
    text: reply,
    founder: founder || null,
  }));

const answerLine = z.union([
  z.strictObject({
    id: text,
    model: text,
    answer: z.strictObject({
      summary: z.string(),
      channel_urls: z.array(z.string()),
      question_topics: z.array(z.enum(REPLY_TOPICS)),
      category: z.enum(REPLY_CATEGORIES),
      confidence: z.enum(CONFIDENCE),
      needs_human: z.boolean(),
    }),
  }),
  z.strictObject({
    id: text,
    model: text,
    unanswered: z.enum(['refused', 'cut_off', 'unreadable']),
  }),
]) satisfies z.ZodType<RecordedAnswer>;

/** Reads a file of the eval. A line that does not fit is named by its number. */
function readLines<T extends { id: string }>(file: string, line: z.ZodType<T>): T[] {
  const seen = new Set<string>();
  return file.split('\n').flatMap((written, i) => {
    if (written.trim() === '') return [];
    const fail = (why: string) => new Error(`line ${i + 1}: ${why}`);
    let value: unknown;
    try {
      value = JSON.parse(written);
    } catch {
      throw fail('not JSON');
    }
    const read = line.safeParse(value);
    if (!read.success) {
      const [issue] = read.error.issues;
      throw fail(`${issue?.path.join('.') || 'the line'}: ${issue?.message ?? 'does not fit'}`);
    }
    if (seen.has(read.data.id)) throw fail(`a second "${read.data.id}"`);
    seen.add(read.data.id);
    return [read.data];
  });
}

export const readSet = (file: string): SetReply[] => readLines(file, setLine);
export const readAnswers = (file: string): RecordedAnswer[] => readLines(file, answerLine);

/** An answer as a line of `answers.jsonl`. */
export function answerRecord(id: string, given: ModelAnswer<ReplyClassification>): RecordedAnswer {
  const { model } = given;
  return given.status === 'answered'
    ? { id, model, answer: given.output }
    : { id, model, unanswered: given.founder };
}

export const answersFile = (answers: readonly RecordedAnswer[]): string =>
  answers.map((answer) => `${JSON.stringify(answer)}\n`).join('');
