import type { Jobs } from './jobs';
import { MONTH_DAYS, type MonthResult } from './month';
import type { QueueWeeks } from './queue-weeks';
import { QUEUE_ITEMS_A_WEEK } from './rates';

const dollars = (cents: bigint): string => {
  const size = cents < 0n ? -cents : cents;
  const whole = (size / 100n).toLocaleString('en-US');
  return `${cents < 0n ? '-' : ''}$${whole}.${String(size % 100n).padStart(2, '0')}`;
};
const count = (many: number): string => many.toLocaleString('en-US');

/** Lines in columns: the first one to the left, the others to the right. */
function table(rows: readonly (readonly string[])[]): string[] {
  const widths = (rows[0] ?? []).map((_, column) =>
    Math.max(...rows.map((row) => (row[column] ?? '').length)),
  );
  return rows.map((row) =>
    `  ${row.map((cell, column) => (column === 0 ? cell.padEnd(widths[0] ?? 0) : cell.padStart(widths[column] ?? 0))).join('  ')}`.trimEnd(),
  );
}

function queueLines({ weeks, kinds, total, aWeek, worst, fits }: QueueWeeks): string[] {
  const seen = kinds.filter((kind) => kind.total > 0);
  const columns = Array.from({ length: weeks }, (_, week) => week);
  return [
    ...table([
      [
        'Founder queue',
        ...columns.map((week) => `week ${week + 1}`),
        'after',
        'by rule',
        'all',
        'a week',
      ],
      ...seen.map((kind) => [
        kind.label,
        ...kind.byWeek.map(count),
        ...[count(kind.after), count(kind.byRule), count(kind.total), kind.aWeek.toFixed(1)],
      ]),
      [
        'All kinds',
        ...columns.map((week) =>
          count(seen.reduce((sum, { byWeek }) => sum + (byWeek[week] ?? 0), 0)),
        ),
        count(seen.reduce((sum, { after }) => sum + after, 0)),
        count(seen.reduce((sum, { byRule }) => sum + byRule, 0)),
        ...[count(total), aWeek.toFixed(1)],
      ],
    ]),
    `  ${fits ? 'Within' : 'OVER'} ${QUEUE_ITEMS_A_WEEK} a week (P36). The most in one week was ${worst}. Week ${weeks} has ${MONTH_DAYS - 7 * (weeks - 1)} days.`,
  ];
}

/** The jobs that took the most of our own time: at this volume, that is what the worker has to do. */
function jobLines({ runs }: Jobs): string[] {
  const longest = [...runs].sort(([, a], [, b]) => b.took - a.took).slice(0, 8);
  const seconds = (milliseconds: number) => `${(milliseconds / 1000).toFixed(1)} s`;
  return table([
    ['What the jobs took here', 'runs', 'all', 'the longest'],
    ...longest.map(([job, { runs: many, took, most }]) => [
      ...[job, count(many), seconds(took), seconds(most)],
    ]),
  ]);
}

/** What a month came to, for whoever ran it. */
export function monthReport(result: MonthResult): string {
  const { tally, world, books, queue, streamers } = result;
  const { deliveries, jobs, alerts } = world;
  const { compared, cash, unmatched } = books;
  return [
    '',
    ...table([
      ['What people did', ''],
      ...[...tally].sort(([a], [b]) => (a < b ? -1 : 1)).map(([what, many]) => [what, count(many)]),
      ['streamers with a code', count(streamers.length)],
    ]),
    '',
    ...table([
      ['What Stripe told us', ''],
      ['events', count(deliveries.events)],
      ['late, and overtaken by others', count(deliveries.late)],
      ['twice', count(deliveries.twice)],
      ['never', count(deliveries.lost)],
      [
        'jobs that failed and ran again',
        count([...jobs.runs.values()].reduce((sum, { failed }) => sum + failed, 0)),
      ],
      ['alerts to the founders', count(alerts.length)],
    ]),
    '',
    ...queueLines(queue),
    '',
    ...jobLines(jobs),
    '',
    ...table([
      ['Compared with Stripe', ''],
      ['payments', count(compared.payments)],
      ['refunds', count(compared.refunds)],
      ['disputes', count(compared.disputes)],
      ['movements on the balance', count(compared.movements)],
      ['postings in the ledger', count(compared.postings)],
      ['balances of streamers', count(compared.streamers)],
    ]),
    '',
    ...table([
      ['From our books to Stripe’s balance', ''],
      ...cash.map(({ label, cents }) => [label, dollars(cents)]),
    ]),
    '',
    ...(unmatched.length === 0
      ? ['Nothing is unmatched: our books and Stripe say the same.']
      : [
          `${count(unmatched.length)} unmatched:`,
          ...unmatched.slice(0, 100).map((one) => `  ${one}`),
          ...(unmatched.length > 100 ? ['  and more'] : []),
        ]),
  ].join('\n');
}
