import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { claudeEnvironmentSchema, EnvironmentError, loadEnvironment, terms } from '@sp/config';
import { claudeClient } from '@sp/integrations';

import { recordedApi, recording } from '../eval/recorded';
import { evalAssistant, EvalStopped } from '../eval/run';
import { readQuestions, readTurns, turnsFile } from '../eval/set';
import { assistantSections } from '../lib/assistant';
import { helpValues } from '../lib/help';

const USAGE = `Usage: pnpm eval:assistant [--mock | --record]

Puts the questions in apps/web/eval/questions.jsonl to the AI assistant of the help pages, as the site
does, and prints how many answers are right and what is wrong with the others. Exits with 1 when
too few are right, when one promises what the refund rules do not give, or when one answers what only
a person may.

  --mock     Replay what the model did in eval/answers.jsonl, without a key
  --record   Write what the model does into eval/answers.jsonl

Needs ANTHROPIC_API_KEY, except with --mock. The real model costs money: the report says how much.`;

function usage(problem?: string): never {
  if (problem) console.error(problem);
  console.error(USAGE);
  process.exit(2);
}

function options() {
  try {
    return parseArgs({
      options: {
        mock: { type: 'boolean', default: false },
        record: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
    }).values;
  } catch (error) {
    return usage(error instanceof Error ? error.message : undefined);
  }
}

const { mock, record, help } = options();
if (help) usage();
if (mock && record) usage('--record keeps what the model does, and --mock does not ask it.');

const file = (name: string) => new URL(`../eval/${name}`, import.meta.url);
const ANSWERS = file('answers.jsonl');
const values = helpValues();
const set = readQuestions(await readFile(file('questions.jsonl'), 'utf8'), values);

/** The key, from the environment; stops with what is missing. */
function apiKey(): string {
  try {
    const { ANTHROPIC_API_KEY: key } = loadEnvironment(claudeEnvironmentSchema);
    return key ?? usage('ANTHROPIC_API_KEY is not set. --mock runs without one.');
  } catch (error) {
    if (error instanceof EnvironmentError) return usage(error.message);
    throw error;
  }
}

/** The model, or what it is replaced with. */
async function answering() {
  if (mock) {
    const answers = readTurns(await readFile(ANSWERS, 'utf8'), values);
    const from = [...new Set(answers.map(({ model }) => model))].join(', ');
    const api = { fetch: recordedApi(set, answers), answers: () => answers };
    return { key: 'none', api, name: `recorded (${from})` };
  }
  return { key: apiKey(), api: recording(set, globalThis.fetch), name: terms.ai_model };
}

const { key, api, name } = await answering();
let fallbacks = 0;
const claude = claudeClient({
  ...{ apiKey: key, model: terms.ai_model, fetch: api.fetch },
  log: ({ fallback }) => {
    if (fallback) fallbacks += 1;
  },
});
try {
  const result = await evalAssistant({
    ...{ claude, sections: assistantSections(), set, answers: name, free: mock },
  });
  console.info(result.report);
  if (fallbacks > 0) console.info(`Answered by another model, after ours declined: ${fallbacks}.`);
  if (record) {
    await writeFile(ANSWERS, turnsFile(api.answers()));
    console.info('Written: apps/web/eval/answers.jsonl.');
  }
  if (!result.passed) process.exitCode = 1;
} catch (error) {
  if (!(error instanceof EvalStopped)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
