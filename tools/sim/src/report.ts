import type { MonthResult } from './month';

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

/** What a month came to, for whoever ran it. */
export function monthReport(result: MonthResult): string {
  const { tally, world, books, streamers } = result;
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
