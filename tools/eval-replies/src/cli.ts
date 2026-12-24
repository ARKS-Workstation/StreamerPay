import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import {
  claudeEnvironmentSchema,
  databaseCaCert,
  EnvironmentError,
  loadEnvironment,
  serviceEnvironmentSchema,
  terms,
} from '@sp/config';
import { filedReplies, postgresSsl, type FiledReplies } from '@sp/db';
import { parseKeyring } from '@sp/domain';
import { claudeClient } from '@sp/integrations';
import postgres from 'postgres';
import { z } from 'zod';

import { recordedApi } from './recorded';
import { evalReplies, EvalStopped } from './run';
import { answerRecord, answersFile, readAnswers, readSet } from './set';

const USAGE = `Usage: pnpm eval:replies [--mock | --record] [--from-db]

Has the model (ai_model) sort the labelled replies in tools/eval-replies/fixtures/replies.jsonl,
and prints how often it files one where the label says. Exits with 1 when too few agree.

  --mock      Replay the answers in fixtures/answers.jsonl, without a key
  --record    Write the model's answers into fixtures/answers.jsonl
  --from-db   Add every reply that a founder filed in the console. The model reads them again; with
              --mock, what it said when they came is compared

Needs ANTHROPIC_API_KEY, except with --mock. --from-db needs APP_ENV, DATABASE_URL and SEALING_KEYS
(and DATABASE_CA_CERT on staging and production).`;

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
        'from-db': { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
    }).values;
  } catch (error) {
    return usage(error instanceof Error ? error.message : undefined);
  }
}

const { mock, record, help, 'from-db': fromDb } = options();
if (help) usage();
if (mock && record) usage('--record keeps what the model says, and --mock does not ask it.');

const fixture = (name: string) => new URL(`../fixtures/${name}`, import.meta.url);
const ANSWERS = fixture('answers.jsonl');
const set = readSet(await readFile(fixture('replies.jsonl'), 'utf8'));

/** Settings from the environment; stops with what is missing of them. */
function settingsFor<T extends z.ZodType>(schema: T): z.output<T> {
  try {
    return loadEnvironment(schema);
  } catch (error) {
    if (error instanceof EnvironmentError) return usage(error.message);
    throw error;
  }
}

/** The model, or what it is replaced with. */
async function answering() {
  if (mock) {
    const answers = readAnswers(await readFile(ANSWERS, 'utf8'));
    const from = [...new Set(answers.map(({ model }) => model))].join(', ');
    return {
      settings: { apiKey: 'none', fetch: recordedApi(set, answers) },
      name: `recorded (${from})`,
    };
  }
  const { ANTHROPIC_API_KEY: apiKey } = settingsFor(claudeEnvironmentSchema);
  if (!apiKey) return usage('ANTHROPIC_API_KEY is not set. --mock runs without one.');
  return { settings: { apiKey }, name: terms.ai_model };
}

/** The replies that founders filed. Their words are opened here and printed nowhere. */
async function fromConsole(): Promise<FiledReplies> {
  const env = settingsFor(
    serviceEnvironmentSchema.extend({
      DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
      DATABASE_CA_CERT: databaseCaCert,
      SEALING_KEYS: z.string(),
    }),
  );
  const sql = postgres(env.DATABASE_URL, {
    max: 1,
    ssl: postgresSsl(env.DATABASE_CA_CERT),
    onnotice: () => undefined,
  });
  try {
    return await filedReplies(
      sql,
      parseKeyring(env.SEALING_KEYS, { min: 32, max: 32 }, 'SEALING_KEYS'),
    );
  } finally {
    await sql.end({ timeout: 5 });
  }
}

const { settings, name } = await answering();
const filed = fromDb ? await fromConsole() : undefined;
let fallbacks = 0;
const claude = claudeClient({
  ...settings,
  model: terms.ai_model,
  log: ({ fallback }) => {
    if (fallback) fallbacks += 1;
  },
});
try {
  const result = await evalReplies({
    claude,
    answers: name,
    set,
    asFiled: mock,
    ...(filed ? { filed } : {}),
  });
  console.info(result.report);
  if (fallbacks > 0) console.info(`Answered by another model, after ours declined: ${fallbacks}.`);
  if (record) {
    await writeFile(
      ANSWERS,
      answersFile(result.answers.map(({ id, answer }) => answerRecord(id, answer))),
    );
    console.info('Written: tools/eval-replies/fixtures/answers.jsonl.');
  }
  if (!result.passed) process.exitCode = 1;
} catch (error) {
  if (!(error instanceof EvalStopped)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
