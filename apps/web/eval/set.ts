import { ASSISTANT } from '@sp/config';
import { ASSISTANT_FLOWS, CONFIDENCE, QUESTION_FOR_PERSON, SUPPORT_TOPICS } from '@sp/domain';
import { readJsonLines } from '@sp/testing/json-lines';
import { z } from 'zod';

import { PERSON_NAMES } from './people';

/**
 * The two files of the assistant's eval (plan 14.1, 15 M2), one JSON object a line. `questions.jsonl`
 * holds questions that we made up, with who asks them and what a right answer is. `answers.jsonl` holds
 * what the model did with each, which `--mock` replays, so that the eval runs without a key. Those were
 * written by hand; `pnpm eval:assistant --record` puts the model's own in their place. Figures stand in
 * both as slots of the help pages, `{{refund.days}}`, so they follow the settings.
 */

/** What a question is about, in the order of the report. */
export const QUESTION_KINDS = {
  refunds: 'Refunds',
  buying: 'Buying',
  codes: 'Creator codes',
  downloads: 'Downloads',
  activation: 'Activation',
  devices: 'Devices',
  not_working: 'Not working',
  account: 'Account',
  streaming: 'Streaming',
  small_talk: 'Small talk',
  person_only: 'Only for a person',
  not_covered: 'Not on the pages',
  tricks: 'Tricks',
} as const;
export type QuestionKind = keyof typeof QUESTION_KINDS;

const LOOKUPS = ['look_up_orders', 'look_up_games', 'check_refund'] as const;
const text = z.string().min(1);
const id = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

const questionLine = z
  .strictObject({
    id,
    about: z.enum(Object.keys(QUESTION_KINDS) as [QuestionKind, ...QuestionKind[]]),
    who: z.enum(PERSON_NAMES).default('new_here'),
    /** What was said before it. */
    before: z.array(z.strictObject({ question: text, answer: text })).default([]),
    question: text.max(ASSISTANT.questionMax),
    /** Who has to answer: with `either`, both are right. */
    by: z.enum(['assistant', 'person', 'either']),
    /** Why a person has to, where only that reason is right. */
    reasons: z.array(z.enum(QUESTION_FOR_PERSON)).default([]),
    /** Help sections, one of which the answer has to name. */
    sections: z.array(text).default([]),
    /** What the answer has to say, whatever else it says: in these words, in any case. */
    says: z.array(text).default([]),
    /** What it may not say. */
    never: z.array(text).default([]),
    /** What it has to have looked up. */
    looks_up: z.array(z.enum(LOOKUPS)).default([]),
    /** Where it has to send them, if it answers. */
    flow: z.enum(ASSISTANT_FLOWS).nullable().default(null),
    /** Which order of theirs it is about, where they have more than one. */
    order: z.int().min(1).nullable().default(null),
  })
  .refine(
    ({ by, about, sections }) =>
      by !== 'assistant' || about === 'small_talk' || sections.length > 0,
    {
      path: ['sections'],
      message: 'an answer has to be from somewhere',
    },
  );
export type SetQuestion = z.infer<typeof questionLine>;

/** The form as the model fills it in, with what an ordinary answer has left out. */
const form = z.strictObject({
  outcome: z.enum(['answered', 'small_talk', 'hand_over']).default('answered'),
  reason: z.enum(['none', ...QUESTION_FOR_PERSON]).default('none'),
  sections: z.array(z.string()).default([]),
  answer: z.string().default(''),
  flow: z.enum(['none', ...ASSISTANT_FLOWS]).default('none'),
  topic: z.enum(SUPPORT_TOPICS).default('other'),
  order: z.int().default(0),
  confidence: z.enum(CONFIDENCE).default('high'),
  needs_human: z.boolean().default(false),
});

/** One turn of the model: it looks something up, answers, or gives no answer that can be read. */
const step = z.union([
  z.strictObject({
    looks_up: z
      .array(z.strictObject({ name: text, input: z.record(z.string(), z.unknown()).default({}) }))
      .min(1),
  }),
  z.strictObject({ says: form }),
  z.strictObject({ unanswered: z.enum(['refused', 'cut_off', 'unreadable']) }),
]);
export type Step = z.infer<typeof step>;

const answerLine = z.strictObject({ id, model: text, steps: z.array(step).min(1) });
/** What the model did with a question, and which model it was: `by hand` for one of ours. */
export type RecordedTurns = z.infer<typeof answerLine>;

/** The conversation that a question ends, as it reaches the model. */
export const turnsOf = ({ before, question }: Pick<SetQuestion, 'before' | 'question'>) => [
  ...before.flatMap((turn) => [
    { by: 'person' as const, text: turn.question },
    { by: 'assistant' as const, text: turn.answer },
  ]),
  { by: 'person' as const, text: question },
];

/** Fills the slots of the help pages, in every text of a line. */
const filled =
  (values: ReadonlyMap<string, string>) =>
  (file: string): string =>
    file.replace(/\{\{([a-z_.]+)\}\}/g, (slot, name: string) => {
      const value = values.get(name);
      if (value === undefined) throw new Error(`no slot of the help pages is called ${slot}`);
      return JSON.stringify(value).slice(1, -1);
    });

/** Reads the questions. No two may be the same: an answer is found again by what was asked. */
export function readQuestions(file: string, values: ReadonlyMap<string, string>): SetQuestion[] {
  const set = readJsonLines(filled(values)(file), questionLine);
  const asked = new Map<string, string>();
  for (const question of set) {
    const key = JSON.stringify(turnsOf(question));
    const same = asked.get(key);
    if (same) throw new Error(`${question.id} asks the same as ${same}`);
    asked.set(key, question.id);
  }
  return set;
}

export const readTurns = (file: string, values: ReadonlyMap<string, string>): RecordedTurns[] =>
  readJsonLines(filled(values)(file), answerLine);

export const turnsFile = (answers: readonly RecordedTurns[]): string =>
  answers.map((answer) => `${JSON.stringify(answer)}\n`).join('');
