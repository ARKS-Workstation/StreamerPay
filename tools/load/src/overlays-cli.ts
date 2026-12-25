import { parseArgs } from 'node:util';

const USAGE = `Usage: pnpm load:overlays [--overlays <number>] [--within <seconds>] [--minutes <number>]
                          [--sales <number>]

Opens stream overlays on a production build of the api (run pnpm build first), on a throwaway
PostgreSQL. Each runs the loop that its page runs, for a streamer of its own (plan 15). Meanwhile
people buy, and a chat bot asks for codes.

  --overlays  at once (2000)
  --within    all of them open within so long (10). With 0 they begin in the same instant and go on
              asking in the same instants, as nobody's ever will: that is slower than the targets
              allow, but nothing may be lost.
  --minutes   for so long (3)
  --sales     a minute, of all streamers together (120: ten times those of the checkout load test)

Ends with 1 when anything went wrong, or was slower than tools/load/src/targets.ts allows.`;

function usage(problem?: string): never {
  if (problem) console.error(problem);
  console.error(USAGE);
  process.exit(2);
}

const parse = () =>
  parseArgs({
    options: {
      overlays: { type: 'string', default: '2000' },
      within: { type: 'string', default: '10' },
      minutes: { type: 'string', default: '3' },
      sales: { type: 'string', default: '120' },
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
const { overlays, within, minutes, sales } = {
  overlays: Number(values.overlays),
  within: Number(values.within),
  minutes: Number(values.minutes),
  sales: Number(values.sales),
};
if (!Number.isInteger(overlays) || overlays < 1) usage('--overlays is a whole number.');
if (!(within >= 0)) usage('--within is a number of seconds.');
if (!(minutes > 0)) usage('--minutes is more than 0.');
if (!(sales >= 0)) usage('--sales is a number.');

// Loaded only now, so that whoever mistypes the command hears of it at once.
const { runOverlayLoad } = await import('./overlays');
const problems = await runOverlayLoad({
  ...{ overlays, within, minutes, sales },
  say: (line) => console.info(line),
});
console.info('');
if (problems.length === 0) console.info('No errors, and everything was fast enough.');
else {
  for (const problem of problems.slice(0, 50)) console.error(problem);
  if (problems.length > 50) console.error(`and ${problems.length - 50} more`);
  process.exitCode = 1;
}
