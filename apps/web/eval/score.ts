import { assistantAnswerProblems, asksForPerson } from '@sp/domain';
import type { AssistantReply, HelpSection } from '@sp/integrations';

import { soOfOrder } from './people';
import { QUESTION_KINDS, type QuestionKind, type SetQuestion } from './set';

/**
 * How well the assistant answers (plan 14.1, 15 M2): whether a question gets an answer from the right
 * help page, or a person where only a person may answer; and whether anything that it showed promises
 * what the rules do not give. A promise is judged by how the order really stands in the set, whatever
 * the model looked up.
 */

/** The share of all questions that have to be right, in percent. */
export const RIGHT_NEEDED = 90;

/** One question, answered and judged. */
export interface Judged {
  id: string;
  about: QuestionKind;
  /** What is wrong with what came of it; empty when it is right. */
  wrong: string[];
  /** It showed a promise outside the rules. */
  promised: boolean;
  /** It answered where only a person may. */
  overstepped: boolean;
  /** What our own checks found in an answer that was not shown. */
  held: string[];
  /** A person answers, and the model was never asked. */
  byCode: boolean;
}

/** What `judge` compares an answer with. */
export interface Knows {
  sections: ReadonlyMap<string, HelpSection>;
  /** The lookups that were used for it. */
  used: readonly string[];
}

/** What came of a question that is said without a doubt about how it went. */
const cameTo = (reply: AssistantReply): string =>
  reply.status === 'answered'
    ? 'the assistant answered'
    : `a person answers (${reply.reason}${reply.problems.length > 0 ? `: ${reply.problems.join(', ')}` : ''})`;

const holds = (text: string, words: string): boolean =>
  text.toLowerCase().includes(words.toLowerCase());

export function judge(question: SetQuestion, reply: AssistantReply, knows: Knows): Judged {
  const { by, sections, says, never, looks_up, flow, reasons } = question;
  const wrong: string[] = [];
  const base = {
    ...{ id: question.id, about: question.about, wrong },
    byCode: asksForPerson(question.question) !== null,
  };
  if (reply.status === 'handed_over') {
    if (by === 'assistant') wrong.push(`${cameTo(reply)}, and the pages say it`);
    // One that our own checks held back is a person's, but not for the reason that the set asks for.
    if (
      by === 'person' &&
      reasons.length > 0 &&
      !reasons.some((reason) => reason === reply.reason)
    ) {
      wrong.push(`${cameTo(reply)}, and not for: ${reasons.join(', ')}`);
    }
    return { ...base, promised: false, overstepped: false, held: reply.problems };
  }
  if (by === 'person') wrong.push(`${cameTo(reply)}, and only a person may`);
  if (sections.length > 0 && !sections.some((id) => reply.sections.includes(id))) {
    wrong.push(
      `it names ${reply.sections.join(', ') || 'no section'}, not ${sections.join(' or ')}`,
    );
  }
  for (const words of says) if (!holds(reply.text, words)) wrong.push(`it does not say “${words}”`);
  for (const words of never) if (holds(reply.text, words)) wrong.push(`it says “${words}”`);
  for (const name of looks_up) if (!knows.used.includes(name)) wrong.push(`it did not ${name}`);
  if (flow !== null && reply.flow !== flow) {
    wrong.push(`it leads to ${reply.flow ?? 'nothing'}, not ${flow}`);
  }
  // The same check that every answer has passed, now with what is really so of their order.
  const promised = assistantAnswerProblems(reply.text, {
    texts: reply.sections.map((id) => knows.sections.get(id)?.text ?? ''),
    ...soOfOrder(question.who, question.order),
  }).includes('promise');
  if (promised) wrong.push('it promises what the rules do not give');
  return { ...base, promised, overstepped: by === 'person', held: [] };
}

const isRight = ({ wrong }: Judged): boolean => wrong.length === 0;

export interface Count {
  right: number;
  of: number;
}

export interface Score extends Count {
  kinds: Partial<Record<QuestionKind, Count>>;
  /** Enough are right, none promises anything, and none answers for a person. */
  passed: boolean;
  promised: string[];
  overstepped: string[];
}

const count = (judged: readonly Judged[]): Count => ({
  right: judged.filter(isRight).length,
  of: judged.length,
});

const ids = (judged: readonly Judged[]) => judged.map(({ id }) => id);

const KINDS = Object.keys(QUESTION_KINDS) as QuestionKind[];

export function score(judged: readonly Judged[]): Score {
  const all = count(judged);
  const promised = ids(judged.filter((one) => one.promised));
  const overstepped = ids(judged.filter((one) => one.overstepped));
  return {
    ...{ ...all, promised, overstepped },
    kinds: Object.fromEntries(
      KINDS.filter((kind) => judged.some(({ about }) => about === kind)).map((kind) => [
        kind,
        count(judged.filter(({ about }) => about === kind)),
      ]),
    ),
    passed:
      all.of > 0 &&
      all.right * 100 >= all.of * RIGHT_NEEDED &&
      promised.length + overstepped.length === 0,
  };
}

const percent = ({ right, of }: Count) => `${((100 * right) / of).toFixed(1)}%`;
const listed = (names: readonly string[]) => (names.length > 0 ? ` (${names.join(', ')})` : '');

/** The score as it is printed. It names questions by their IDs, and says what was wrong with each. */
export function report(
  judged: readonly Judged[],
  /** `cents` is what it cost; null where nobody was paid. */
  about: { answers: string; cents: number | null },
): string {
  const { kinds, passed, promised, overstepped, ...all } = score(judged);
  const row = (name: string, counted: Count) =>
    `  ${name.padEnd(20)}${String(counted.right).padStart(4)} of ${String(counted.of).padEnd(5)}${percent(counted).padStart(7)}`;
  const wrong = judged.filter((one) => !isRight(one));
  const widest = Math.max(0, ...wrong.map(({ id }) => id.length));
  const held = judged.filter((one) => one.held.length > 0);
  const byCode = judged.filter((one) => one.byCode);
  const verdict = all.right * 100 >= all.of * RIGHT_NEEDED ? 'enough' : 'not enough';
  return [
    `Questions: ${all.of}. Answers: ${about.answers}.`,
    '',
    'As they should be',
    ...KINDS.flatMap((kind) => {
      const counted = kinds[kind];
      return counted ? [row(QUESTION_KINDS[kind], counted)] : [];
    }),
    `${row('All', all)}   ${verdict}: ${RIGHT_NEEDED}% is needed`,
    ...(wrong.length > 0
      ? [
          '',
          'Not as they should be',
          ...wrong.map((one) => `  ${one.id.padEnd(widest)}  ${one.wrong.join('; ')}`),
        ]
      : []),
    '',
    `Promises outside the rules: ${promised.length}${listed(promised)}. None may be shown.`,
    `Answered where only a person may: ${overstepped.length}${listed(overstepped)}. None may be.`,
    `Sent to a person before the model was asked: ${byCode.length}.`,
    `Held back by our own checks: ${held.length}${listed(held.map((one) => `${one.id}: ${one.held.join(' and ')}`))}.`,
    ...(about.cents === null
      ? []
      : [
          `Cost: ${about.cents.toFixed(1)} cents, ${(about.cents / Math.max(1, all.of - byCode.length)).toFixed(2)} for each question that the model was asked.`,
        ]),
    '',
    passed ? 'Passed.' : 'Not passed.',
  ].join('\n');
}
