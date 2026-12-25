import { createReadStream } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';

import {
  claudeEnvironmentSchema,
  databaseCaCert,
  EnvironmentError,
  loadEnvironment,
  serviceEnvironmentSchema,
  terms,
} from '@sp/config';
import { postgresSsl } from '@sp/db';
import { CsvError, ReplyImportError, type OldReply } from '@sp/domain';
import { claudeClient, csvFileReplies, mboxReplies, startsLikeMbox } from '@sp/integrations';
import postgres from 'postgres';
import { z } from 'zod';

import { runReplyImport } from './replies';

const USAGE = `Usage: pnpm leads:import-replies <mailbox.mbox or replies.csv> --dry-run | --commit
  [--from-column <header>] [--text-column <header>] [--subject-column <header>]
  [--date-column <header>]

Finds the channel links in old replies to the form's automatic email, for leads that have none.
An mbox is what Gmail, Apple Mail and Thunderbird export; it may be a whole mailbox. A CSV has a
row for each message, its columns found by their usual headers (from, body, subject, date) or named.
Needs APP_ENV and DATABASE_URL (and DATABASE_CA_CERT on staging and production). With
ANTHROPIC_API_KEY, Claude reads the replies in which a search finds no link.`;

function usage(problem?: string): never {
  if (problem) console.error(problem);
  console.error(USAGE);
  process.exit(2);
}

function parse() {
  return parseArgs({
    allowPositionals: true,
    options: {
      'dry-run': { type: 'boolean' },
      commit: { type: 'boolean' },
      'from-column': { type: 'string' },
      'text-column': { type: 'string' },
      'subject-column': { type: 'string' },
      'date-column': { type: 'string' },
      help: { type: 'boolean' },
    },
  });
}
let args: ReturnType<typeof parse>;
try {
  args = parse();
} catch (error) {
  usage(error instanceof Error ? error.message : undefined);
}
const { values, positionals } = args;
if (values.help) usage();
const [file = ''] = positionals;
if (positionals.length !== 1) usage('Name one mbox or CSV file.');
if (Boolean(values['dry-run']) === Boolean(values.commit)) usage('Choose --dry-run or --commit.');

/** Whether the file is an mbox; stops when it cannot be read. */
async function isMbox(): Promise<boolean> {
  const found = await stat(file).catch(() => null);
  // Apple Mail exports a folder that ends in .mbox.
  if (found?.isDirectory()) usage(`${file} is a folder: name the file called mbox in it.`);
  const handle = await open(file).catch(() => usage(`Cannot read ${file}.`));
  try {
    const { buffer } = await handle.read(Buffer.alloc(5), 0, 5, 0);
    return startsLikeMbox(buffer);
  } finally {
    await handle.close();
  }
}

async function csvRows(): Promise<OldReply[]> {
  const [from, text, subject, date] = [
    values['from-column'],
    values['text-column'],
    values['subject-column'],
    values['date-column'],
  ];
  try {
    return csvFileReplies(await readFile(file), {
      ...(from ? { from } : {}),
      ...(text ? { text } : {}),
      ...(subject ? { subject } : {}),
      ...(date ? { date } : {}),
    });
  } catch (error) {
    if (!(error instanceof CsvError) && !(error instanceof ReplyImportError)) throw error;
    const header = error instanceof ReplyImportError ? error.header : [];
    console.error(
      header.length > 0
        ? `${error.message} Name it with a --…-column flag. The file's columns: ${header.map((name) => `"${name}"`).join(', ')}.`
        : error.message,
    );
    process.exit(1);
  }
}

const mbox = await isMbox();
const replies = mbox ? mboxReplies(createReadStream(file)) : await csvRows();

const env = (() => {
  try {
    return loadEnvironment(
      serviceEnvironmentSchema.extend({
        DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
        DATABASE_CA_CERT: databaseCaCert,
        ANTHROPIC_API_KEY: claudeEnvironmentSchema.shape.ANTHROPIC_API_KEY,
      }),
    );
  } catch (error) {
    if (error instanceof EnvironmentError) usage(error.message);
    throw error;
  }
})();
const sql = postgres(env.DATABASE_URL, {
  max: 2,
  ssl: postgresSsl(env.DATABASE_CA_CERT),
  onnotice: () => undefined,
});
try {
  const { report } = await runReplyImport({
    replies,
    file: basename(file),
    unit: mbox ? 'message' : 'line',
    mode: values.commit ? 'commit' : 'dry-run',
    sql,
    claude: env.ANTHROPIC_API_KEY
      ? claudeClient({
          apiKey: env.ANTHROPIC_API_KEY,
          model: terms.ai_model,
          log: () => undefined,
        })
      : null,
  });
  console.info(report);
} finally {
  await sql.end({ timeout: 5 });
}
