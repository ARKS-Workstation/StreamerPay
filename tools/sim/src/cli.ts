import { randomInt, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

import { startThrowawayCluster } from '@sp/testing/cluster';
import postgres from 'postgres';

import { runMonth, type MonthOptions } from './month';
import { monthReport } from './report';

const USAGE = `Usage: pnpm sim:month --fixtures [--volume <sales>] [--seed <number>] [--from <YYYY-MM-DD>]
  [--log <level>]

Runs a month of sales, refunds, disputes and fraud signals through the real checkout, webhook and
jobs, on a clock of its own and with a stand-in for Stripe, and compares the books with Stripe's.
Ends with 1 when anything is unmatched, or when a month of --volume 1000 or more has more than 40
items a week for a founder to decide (P36).

  --volume  people who pay for a game (300)
  --seed    the same seed gives the same month (a new one each time, and printed)
  --from    its first day, in the future (the first day of the month after next)
  --log     what the services write into their logs, from this level on, such as warn (nothing)

It starts a PostgreSQL of its own (PG_BIN), or makes a database of its own at DATABASE_URL and drops
it again. --stripe-test, for Stripe's own test mode, needs the company's test keys (task M2.37).`;

/** From here on a month shows how often things happen, and not that each of them works. */
const LARGE = 1_000;

function usage(problem?: string): never {
  if (problem) console.error(problem);
  console.error(USAGE);
  process.exit(2);
}

function parse() {
  return parseArgs({
    options: {
      fixtures: { type: 'boolean' },
      'stripe-test': { type: 'boolean' },
      volume: { type: 'string', default: '300' },
      seed: { type: 'string' },
      from: { type: 'string' },
      log: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
}
let values: ReturnType<typeof parse>['values'];
try {
  ({ values } = parse());
} catch (error) {
  usage(error instanceof Error ? error.message : undefined);
}
if (values.help) usage();
if (values['stripe-test']) usage('Stripe’s test mode needs the company’s test keys (M2.37).');
if (!values.fixtures) usage('Say --fixtures.');

const whole = (name: string, text: string, most: number): number => {
  const number = Number(text);
  if (!Number.isInteger(number) || number < 1 || number > most) {
    usage(`--${name} is a whole number from 1 to ${most}.`);
  }
  return number;
};
const sales = whole('volume', values.volume, 100_000);
const seed =
  values.seed === undefined ? randomInt(1, 1_000_000) : whole('seed', values.seed, 2 ** 31);
const today = new Date();
const from = values.from
  ? new Date(`${values.from}T00:00:00Z`)
  : new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 2, 1));
if (!(from > today)) usage('--from is a day in the future, as YYYY-MM-DD.');

/** An empty database: on a server of its own, or on the one we are given. */
async function database(): Promise<{ url: string; drop: () => Promise<void> }> {
  const given = process.env.DATABASE_URL;
  if (!given) {
    const cluster = await startThrowawayCluster();
    return { url: cluster.adminUrl, drop: cluster.stop };
  }
  const name = `sp_sim_${randomUUID().replaceAll('-', '')}`;
  const as = async (statement: string) => {
    const admin = postgres(given, { max: 1, onnotice: () => undefined });
    await admin.unsafe(statement).finally(() => admin.end());
  };
  await as(`CREATE DATABASE "${name}" TEMPLATE template0`);
  const url = new URL(given);
  url.pathname = `/${name}`;
  return { url: url.href, drop: () => as(`DROP DATABASE "${name}" WITH (FORCE)`) };
}

const began = performance.now();
const seconds = () => Math.round((performance.now() - began) / 1000);
const day = from.toISOString().slice(0, 10);
console.info(
  `A month of ${sales} sales from ${day}, seed ${seed}. The same again: pnpm sim:month --fixtures --volume ${sales} --seed ${seed} --from ${day}`,
);
const { url: databaseUrl, drop } = await database();
let ended = false;
const stop = async () => {
  if (ended) return;
  ended = true;
  await drop();
};
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => void stop().finally(() => process.exit(130)));
}
try {
  let last = 0;
  const progress: MonthOptions['progress'] = ({ day: nth, days, payments }) => {
    if (seconds() - last < 20) return;
    last = seconds();
    const memory = Math.round(process.memoryUsage().rss / 1e6);
    console.info(`day ${nth} of ${days}, ${payments} payments, ${last} s, ${memory} MB`);
  };
  const result = await runMonth({
    ...{ databaseUrl, sales, seed, from, progress },
    ...(values.log ? { logLevel: values.log } : {}),
    eachOnce: sales < LARGE,
  });
  try {
    console.info(monthReport(result));
    const { books, queue } = result;
    if (books.unmatched.length > 0 || (sales >= LARGE && !queue.fits)) process.exitCode = 1;
  } finally {
    await result.world.close();
  }
  console.info(`${seconds()} s, ${Math.round(process.memoryUsage().rss / 1e6)} MB`);
} finally {
  await stop();
}
