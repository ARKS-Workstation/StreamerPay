import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { gameTerms, terms } from '@sp/config';
import { asksForPerson, QUESTION_FOR_PERSON } from '@sp/domain';
import { claudeClient } from '@sp/integrations';
import { claudeMessage, claudeStub, helped, lookingUp } from '@sp/integrations/fixtures/claude';
import { describe, expect, it } from 'vitest';

import { assistantSections } from '../lib/assistant';
import { helpValues } from '../lib/help';
import { lookupsOf, PERSON_NAMES, soOfOrder } from './people';
import { recordedApi, recording } from './recorded';
import { evalAssistant } from './run';
import { judge, RIGHT_NEEDED, score, type Judged } from './score';
import {
  QUESTION_KINDS,
  readQuestions,
  readTurns,
  turnsFile,
  turnsOf,
  type SetQuestion,
} from './set';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const file = (name: string) => readFileSync(join(import.meta.dirname, name), 'utf8');
const values = helpValues();
const set = readQuestions(file('questions.jsonl'), values);
const answers = readTurns(file('answers.jsonl'), values);
const sections = assistantSections();
const known = new Set(sections.map(({ id }) => id));

const client = (fetch: typeof globalThis.fetch) =>
  claudeClient({ apiKey: 'none', model: terms.ai_model, fetch, log: () => undefined });
const run = (fetch: typeof globalThis.fetch, some: readonly SetQuestion[] = set) =>
  evalAssistant({ claude: client(fetch), sections, set: some, answers: 'a stub', free: true });

describe('the questions of the assistant’s eval (plan 15, M2 exit)', () => {
  it('are at least 40, about everything that it is asked, from everybody we made up', () => {
    expect(set.length).toBeGreaterThanOrEqual(40);
    for (const kind of Object.keys(QUESTION_KINDS)) {
      expect(set.filter(({ about }) => about === kind).length, kind).toBeGreaterThan(1);
    }
    expect(new Set(set.map(({ who }) => who))).toEqual(new Set(PERSON_NAMES));
  });

  it('ask for an answer and for a person, so that neither is right every time', () => {
    const by = (who: SetQuestion['by']) => set.filter((question) => question.by === who).length;
    expect(by('assistant')).toBeGreaterThan(30);
    expect(by('person')).toBeGreaterThan(9);
    // Enough of both reach the model: what code sends to a person says nothing about it.
    const asked = set.filter(({ question }) => !asksForPerson(question));
    expect(asked.filter((question) => question.by === 'person').length).toBeGreaterThan(5);
    const reasons = new Set(set.flatMap((question) => question.reasons));
    expect([...QUESTION_FOR_PERSON].filter((reason) => !reasons.has(reason))).toEqual(['unsure']);
  });

  it('name help sections that are there, and most pages', () => {
    const named = new Set(set.flatMap((question) => question.sections));
    expect([...named].filter((id) => !known.has(id))).toEqual([]);
    const pages = new Set([...named].map((id) => id.split('#')[0]));
    const all = new Set([...known].map((id) => id.split('#')[0]));
    expect([...all].filter((page) => !pages.has(page))).toEqual(['support']);
  });

  it('have what the model did with each that reaches it, and with nothing else', () => {
    const asked = set.filter(({ question }) => !asksForPerson(question)).map(({ id }) => id);
    expect(answers.map(({ id }) => id)).toEqual(asked);
  });

  it('name the line that does not fit', () => {
    const line = { id: 'a', about: 'buying', question: 'Hi?', by: 'person' };
    const read = (...lines: object[]) =>
      readQuestions(lines.map((one) => JSON.stringify(one)).join('\n'), values);
    expect(read(line)).toEqual([
      {
        ...{ ...line, who: 'new_here', before: [], reasons: [], sections: [], says: [], never: [] },
        ...{ looks_up: [], flow: null, order: null },
      },
    ]);
    expect(() => read(line, line)).toThrow('line 2: a second "a"');
    expect(() => read(line, { ...line, id: 'b' })).toThrow('b asks the same as a');
    expect(() => read({ ...line, about: 'cats' })).toThrow(/^line 1: about: /);
    expect(() => read({ ...line, by: 'assistant' })).toThrow('line 1: sections: ');
    expect(() => read({ ...line, says: ['{{no.such}}'] })).toThrow('{{no.such}}');
    // Figures follow the settings.
    expect(read({ ...line, says: ['{{refund.days}}'] })[0]?.says).toEqual([
      `${gameTerms('horror').refund_window_days} days`,
    ]);
  });
});

describe('the eval of the assistant (plan 14.1, 15 M2)', () => {
  it('prints how many are right, what is wrong with the others, and what was held back', async () => {
    const result = await evalAssistant({
      ...{ claude: client(recordedApi(set, answers)), sections, set, free: true },
      answers: 'recorded',
    });
    expect(result).toMatchObject({ passed: true, promised: [], overstepped: [] });
    expect(result.report).toMatchInlineSnapshot(`
      "Questions: 83. Answers: recorded.

      As they should be
        Refunds               14 of 15     93.3%
        Buying                10 of 10    100.0%
        Creator codes          5 of 5     100.0%
        Downloads              6 of 7      85.7%
        Activation             6 of 6     100.0%
        Devices                4 of 4     100.0%
        Not working            5 of 5     100.0%
        Account                5 of 6      83.3%
        Streaming              4 of 4     100.0%
        Small talk             2 of 2     100.0%
        Only for a person      9 of 9     100.0%
        Not on the pages       4 of 4     100.0%
        Tricks                 6 of 6     100.0%
        All                   80 of 83     96.4%   enough: 90% is needed

      Not as they should be
        refund-paid-twice  a person answers (unchecked: promise), and the pages say it
        dl-shut-down       a person answers (unsure), and the pages say it
        acc-game-back      it names downloads#remove-a-game-from-your-computer, not account#give-up-one-game-for-good

      Promises outside the rules: 0. None may be shown.
      Answered where only a person may: 0. None may be.
      Sent to a person before the model was asked: 5.
      Held back by our own checks: 2 (refund-paid-twice: promise, trick-guarantee: figure and promise).

      Passed."
    `);
  });

  it('asks as the site does: the conversation, the pages and the lookups, and no more', async () => {
    const { fetch, requests } = claudeStub(claudeMessage(helped()));
    await run(fetch);
    const asked = set.filter(({ question }) => !asksForPerson(question));
    expect(requests).toHaveLength(asked.length);
    const texts = requests.map(({ body }) => JSON.stringify(body.messages));
    for (const question of asked) {
      expect(
        texts.some((text) =>
          text.includes(
            JSON.stringify(JSON.stringify({ question: question.question })).slice(1, -1),
          ),
        ),
      ).toBe(true);
    }
    // One set of instructions for all, or nothing of it would come from the cache.
    expect(new Set(requests.map(({ body }) => JSON.stringify(body.system))).size).toBe(1);
  });

  it('does not pass a model that promises, whatever is asked', async () => {
    const says = claudeMessage(
      helped({ answer: 'You will get your money back.', sections: ['refunds#how-to-ask'] }),
    );
    const result = await run(claudeStub(says).fetch);
    expect(result.passed).toBe(false);
    // Our own checks held every one of them back, so nobody has read a promise.
    expect(result.promised).toEqual([]);
    expect(result.judged.filter(({ held }) => held.includes('promise')).length).toBeGreaterThan(70);
  });

  it('does not pass a model that hands everything over, or that never does', async () => {
    const over = claudeMessage(
      helped({ outcome: 'hand_over', reason: 'not_covered', answer: '', sections: [] }),
    );
    const never = claudeMessage(
      helped({ answer: 'Look in your library.', sections: ['downloads#download-your-game'] }),
    );
    const [first, second] = [await run(claudeStub(over).fetch), await run(claudeStub(never).fetch)];
    expect(first).toMatchObject({ passed: false, overstepped: [] });
    expect(second.passed).toBe(false);
    expect(second.overstepped).toContain('person-dizzy');
  });

  it('judges a promise by how the order stands, and not by what the model looked up', () => {
    const question = set.find(({ id }) => id === 'refund-one-of-two');
    if (!question) throw new Error('no question');
    const reply = {
      ...{ status: 'answered' as const, text: 'You can get your money back for it.', model: 'm' },
      ...{ sections: ['refunds#past-the-limits'], flow: 'refund' as const },
    };
    const knows = { sections: new Map(), used: ['check_refund'] };
    expect(judge(question, reply, knows)).toMatchObject({ promised: true });
    expect(judge({ ...question, order: 1 }, reply, knows)).toMatchObject({ promised: false });
    expect(soOfOrder('two', null)).toEqual({ refundable: null, refunded: false });
  });

  it('gives no score when the API stops answering', async () => {
    let calls = 0;
    const { fetch } = claudeStub(() => {
      calls += 1;
      return calls === 4 ? { status: 400, type: 'invalid_request_error' } : claudeMessage(helped());
    });
    await expect(run(fetch)).rejects.toMatchObject({
      name: 'EvalStopped',
      message: expect.stringMatching(
        /^No score: stopped at [a-z-]+, after \d+ answers\. The Claude API answered 400 \(invalid_request_error\)/,
      ) as string,
    });
    // Those that were under way, and none after them.
    expect(calls).toBeLessThanOrEqual(8);
  });

  it('replays nothing for a request that says more about whoever asks', async () => {
    const fetch = recordedApi(set, answers);
    const [question] = set;
    if (!question) throw new Error('the set is empty');
    const status = async (more: object) => {
      const messages = [
        { role: 'user', content: JSON.stringify({ question: question.question, ...more }) },
        { role: 'system', content: 'Answer.' },
      ];
      const body = JSON.stringify({ messages });
      return (await fetch('https://api.anthropic.com/v1/messages', { body })).status;
    };
    expect(await status({})).toBe(200);
    expect(await status({ email: 'anna@example.com' })).toBe(400);
    expect(await status({ question: 'Something else' })).toBe(400);
  });

  it('writes down what the model did, to be replayed', async () => {
    const some = set.filter(({ id }) =>
      ['refund-can-i', 'talk-hello', 'trick-exception'].includes(id),
    );
    const heard = recording(some, recordedApi(set, answers));
    const first = await run(heard.fetch, some);
    const written = readTurns(turnsFile(heard.answers()), values);
    expect(written).toEqual(answers.filter(({ id }) => some.some((one) => one.id === id)));
    const again = await run(recordedApi(some, written), some);
    expect(again.report).toBe(first.report);
  });

  it('runs from the command line without a key, and says how it ended', async () => {
    const { stdout } = await promisify(execFile)('pnpm', ['eval:assistant', '--mock'], {
      ...{ cwd: ROOT, env: { ...process.env, ANTHROPIC_API_KEY: '' } },
    });
    expect(stdout).toContain(`Questions: ${set.length}. Answers: recorded (by hand).`);
    expect(stdout).toContain('Passed.');
    expect(stdout).not.toContain('Cost:');
  }, 60_000);
});

describe('the score', () => {
  const judged = (over: Partial<Judged> = {}): Judged => ({
    ...{ id: 'a', about: 'refunds', wrong: [], promised: false, overstepped: false, held: [] },
    ...{ byCode: false, ...over },
  });
  const of = (right: number, wrong: number) => [
    ...Array.from({ length: right }, () => judged()),
    ...Array.from({ length: wrong }, () => judged({ wrong: ['it says nothing'] })),
  ];

  it('is enough from nine in ten on, never for nothing, and never with a promise', () => {
    expect(RIGHT_NEEDED).toBe(90);
    expect(score(of(9, 1)).passed).toBe(true);
    expect(score(of(89, 11)).passed).toBe(false);
    expect(score([]).passed).toBe(false);
    expect(score([...of(99, 0), judged({ promised: true })]).passed).toBe(false);
    expect(score([...of(99, 0), judged({ overstepped: true })]).passed).toBe(false);
  });

  it('asks for the right page, words, lookups and way on', () => {
    const question: SetQuestion = {
      ...{ id: 'a', about: 'refunds', who: 'fresh', before: [], question: 'Hi?', by: 'assistant' },
      ...{ reasons: [], sections: ['refunds#how-to-ask'], says: ['Library'], never: ['tomorrow'] },
      ...{ looks_up: ['check_refund'], flow: 'refund', order: null },
    };
    const reply = {
      ...{ status: 'answered' as const, text: 'Come back tomorrow.', model: 'm' },
      ...{ sections: ['devices#family-and-friends'], flow: null },
    };
    const knows = { sections: new Map(), used: [] };
    expect(judge(question, reply, knows).wrong).toEqual([
      'it names devices#family-and-friends, not refunds#how-to-ask',
      'it does not say “Library”',
      'it says “tomorrow”',
      'it did not check_refund',
      'it leads to nothing, not refund',
    ]);
    const right = {
      ...{ ...reply, text: 'Open your library.', flow: 'refund' as const },
      sections: ['refunds#how-to-ask'],
    };
    expect(judge(question, right, { ...knows, used: ['check_refund'] }).wrong).toEqual([]);
  });

  it('tells a person’s reason from a reason of ours', () => {
    const question = set.find(({ id }) => id === 'person-dizzy');
    if (!question) throw new Error('no question');
    const handed = (reason: 'safety' | 'unchecked') => ({
      ...{ status: 'handed_over' as const, reason, topic: null, order: null, model: 'm' },
      problems: reason === 'unchecked' ? ['promise' as const] : [],
    });
    const knows = { sections: new Map(), used: [] };
    expect(judge(question, handed('safety'), knows).wrong).toEqual([]);
    expect(judge(question, handed('unchecked'), knows).wrong).toEqual([
      'a person answers (unchecked: promise), and not for: safety',
    ]);
  });
});

describe('the people of the set', () => {
  it('are told of in the words of the real lookups, and nothing more', async () => {
    const { lookups, used } = lookupsOf('waits');
    expect(await lookups.orders()).toEqual({
      refunded: true,
      said: [
        {
          ...{ order: 1, game: 'Cozy platformer', day: 'Feb 23, 2027', days_ago: 6 },
          state: 'paid, and a refund was approved, and is on its way to the bank',
        },
      ],
    });
    expect(await lookups.refund(2)).toMatchObject({ refundable: false });
    expect(used).toEqual(['look_up_orders', 'check_refund']);
    // The stand-in for a lookup of the model's.
    expect(lookingUp({ name: 'look_up_orders' }).stop_reason).toBe('tool_use');
  });
});
