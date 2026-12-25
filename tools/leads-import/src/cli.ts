import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';

import type { DateOrder } from '@sp/domain';

const USAGE = `Usage: pnpm leads:import <file.csv> --dry-run | --commit
  [--email-column <header>] [--name-column <header>] [--date-column <header>]
  [--channel-column <header>] [--notes-column <header>] [--date-order iso|mdy|dmy]

Columns are found by their usual headers (email, name, form date, channel URL, notes); name a
header to use another. Dates like 3/4/2026 are read only with --date-order (mdy or dmy).
Needs DATABASE_URL (and DATABASE_CA_CERT on staging and production), and ACCOUNT_HASH_KEYS to know
the streamers who deleted their account.`;

function usage(problem?: string): never {
  if (problem) console.error(problem);
  console.error(USAGE);
  process.exit(2);
}

let args: ReturnType<typeof parse>;
function parse() {
  return parseArgs({
    allowPositionals: true,
    options: {
      'dry-run': { type: 'boolean' },
      commit: { type: 'boolean' },
      'email-column': { type: 'string' },
      'name-column': { type: 'string' },
      'date-column': { type: 'string' },
      'channel-column': { type: 'string' },
      'notes-column': { type: 'string' },
      'date-order': { type: 'string' },
      help: { type: 'boolean' },
    },
  });
}
try {
  args = parse();
} catch (error) {
  usage(error instanceof Error ? error.message : undefined);
}
const { values, positionals } = args;
if (values.help) usage();
if (positionals.length !== 1) usage('Name one CSV file.');
if (Boolean(values['dry-run']) === Boolean(values.commit)) usage('Choose --dry-run or --commit.');
const dateOrder = values['date-order'] ?? 'iso';
if (!['iso', 'mdy', 'dmy'].includes(dateOrder)) usage('--date-order is iso, mdy or dmy.');

const file = positionals[0] ?? '';
const text = await readFile(file, 'utf8').catch(() => usage(`Cannot read ${file}.`));

// Loaded only now, so that whoever mistypes the command hears of it at once.
const [
  { databaseCaCert, loadEnvironment, serviceEnvironmentSchema },
  { postgresSsl },
  { CsvError, KEY_ENV, LeadImportError, parseKeyring },
  { createMailDomainChecker },
  { default: postgres },
  { z },
  { runLeadImport },
] = await Promise.all([
  import('@sp/config'),
  import('@sp/db'),
  import('@sp/domain'),
  import('@sp/integrations'),
  import('postgres'),
  import('zod'),
  import('./run'),
]);
const env = loadEnvironment(
  serviceEnvironmentSchema.extend({
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    DATABASE_CA_CERT: databaseCaCert,
    [KEY_ENV.accountHash]: z.string().optional(),
  }),
);
const hashKeys = env[KEY_ENV.accountHash];
if (!hashKeys) {
  console.warn('ACCOUNT_HASH_KEYS is not set: streamers who deleted their account count as new.');
}
const sql = postgres(env.DATABASE_URL, {
  max: 2,
  ssl: postgresSsl(env.DATABASE_CA_CERT),
  onnotice: () => undefined,
});
const checkDomain = createMailDomainChecker();
try {
  const result = await runLeadImport({
    text,
    file: basename(file),
    mode: values.commit ? 'commit' : 'dry-run',
    overrides: {
      ...(values['email-column'] ? { email: values['email-column'] } : {}),
      ...(values['name-column'] ? { name: values['name-column'] } : {}),
      ...(values['date-column'] ? { formDate: values['date-column'] } : {}),
      ...(values['channel-column'] ? { channelUrl: values['channel-column'] } : {}),
      ...(values['notes-column'] ? { notes: values['notes-column'] } : {}),
    },
    dateOrder: dateOrder as DateOrder,
    sql,
    keys: hashKeys ? parseKeyring(hashKeys, { min: 32, max: 64 }, KEY_ENV.accountHash) : null,
    checkDomain,
    dnsWorks: checkDomain.dnsWorks,
  });
  console.info(result.report);
} catch (error) {
  if (error instanceof LeadImportError) {
    // The console offers the columns to choose from; here they are named with a flag.
    const columns = error.header.map((name) => `"${name}"`).join(', ');
    const hint =
      error.problem === 'no_email'
        ? ` Pass its name with --email-column. The file's columns: ${columns}.`
        : error.problem === 'shared_column'
          ? ' Name the columns with the --…-column flags.'
          : error.problem === 'unknown_header'
            ? ` The file's columns: ${columns}.`
            : '';
    console.error(`${error.message}${hint}`);
    process.exitCode = 1;
  } else if (error instanceof CsvError) {
    console.error(error.message);
    process.exitCode = 1;
  } else {
    throw error;
  }
} finally {
  await sql.end({ timeout: 5 });
}
