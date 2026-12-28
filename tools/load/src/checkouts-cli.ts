import { parseArgs } from 'node:util';

const USAGE = `Usage: pnpm load:checkouts [--checkouts <number>] [--minutes <number>]

Sends buyers through the checkout of a production build (run pnpm build first): the web app, the api
and the worker, each as it runs on the servers, on a throwaway PostgreSQL, with a stand-in for Stripe.
About 700 checkouts in one hour are ten times what an hour of Q4 brings on average (plan 15).

  --checkouts  at least so many (700)
  --minutes    begun evenly over so long (60). The same number in 10 minutes is the harder test.

Ends with 1 when anything went wrong, or was slower than tools/load/src/targets.ts allows.`;

function usage(problem?: string): never {
  if (problem) console.error(problem);
  console.error(USAGE);
  process.exit(2);
}

const parse = () =>
  parseArgs({
    options: {
      checkouts: { type: 'string', default: '700' },
      minutes: { type: 'string', default: '60' },
      help: { type: 'boolean' },
    },
  });
let values: ReturnType<typeof parse>['values'];
try {
  ({ values } = parse());
} catch (error) {
  usage(error instanceof Error ? error.message : undefined);
}
if (values.help) usage();
const [checkouts, minutes] = [Number(values.checkouts), Number(values.minutes)];
if (!Number.isInteger(checkouts) || checkouts < 1) usage('--checkouts is a whole number.');
if (!(minutes > 0)) usage('--minutes is more than 0.');

// Loaded only now, so that whoever mistypes the command hears of it at once.
const { runCheckoutLoad } = await import('./checkouts');
const problems = await runCheckoutLoad({ checkouts, minutes, say: (line) => console.info(line) });
console.info('');
if (problems.length === 0) console.info('No errors, and everything was fast enough.');
else {
  for (const problem of problems.slice(0, 50)) console.error(problem);
  if (problems.length > 50) console.error(`and ${problems.length - 50} more`);
  process.exitCode = 1;
}
