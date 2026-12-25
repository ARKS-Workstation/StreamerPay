import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { BUYERS_BY_HAND_AFTER_DAYS, EARLIER_PAYOUT_MINIMUMS, PAYOUT_WATCH } from './payouts';
import { terms } from './terms';

const text = readFileSync(
  fileURLToPath(new URL('../../../content/legal/creator.md', import.meta.url)),
  'utf8',
);
/** The text of one clause, such as 14.7. */
const clause = (number: string) =>
  text.split('\n').find((line) => line.startsWith(`**${number}** `)) ?? '';

describe('the numbers of the payout rules (plan 7.1, T25, T26)', () => {
  it('are the ones the Creator Terms promise', () => {
    const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
    expect(text).toContain(`are at least ${terms.first_payout_min_age_days} days old, counted`);
    expect(text).toContain(`from at least ${terms.first_payout_min_buyers} Different Buyers;`);
    expect(text).toContain(`add up to at least ${dollars(terms.first_payout_min_cents)};`);
    expect(clause('14.3')).toContain(`balance is at least ${dollars(terms.payout_min_cents)}.`);
    expect(clause('14.7')).toContain(`Once ${BUYERS_BY_HAND_AFTER_DAYS} days have passed since`);
    expect(clause('15.2')).toContain(
      `not confirmed ${PAYOUT_WATCH.confirmedWithinDays} days after`,
    );
    expect(clause('15.9')).toContain(`the latest ${PAYOUT_WATCH.leavesWithinDays} working days`);
  });

  it('keep every minimum that was raised, for who had reached it (Creator Terms 29.6)', () => {
    const history = [
      ...EARLIER_PAYOUT_MINIMUMS,
      {
        until: new Date(8.64e15),
        firstPayoutMinCents: terms.first_payout_min_cents,
        payoutMinCents: terms.payout_min_cents,
      },
    ];
    // What we started with. Whoever raises a minimum adds what it was, and when that ended.
    expect(history[0]).toMatchObject({ firstPayoutMinCents: 2500, payoutMinCents: 5000 });
    const ends = history.map(({ until }) => until.getTime());
    expect(ends).toEqual([...new Set(ends)].sort((a, b) => a - b));
  });
});
