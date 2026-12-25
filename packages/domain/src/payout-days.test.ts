import { describe, expect, it } from 'vitest';

import {
  addWorkingDays,
  isWorkingDay,
  nextPayoutDay,
  payoutDay,
  payoutPeriod,
  workingDaysSince,
} from './payout-days';

const at = (iso: string) => new Date(iso);
const day = (date: Date) => date.toISOString().slice(0, 10);

describe('payout days (plan 7.2, P8)', () => {
  it('prepares a batch on the first working day of its month', () => {
    // Mondays, a Saturday, a Sunday, and an ordinary Thursday.
    expect(day(payoutDay('2027-02-01'))).toBe('2027-02-01');
    expect(day(payoutDay('2027-05-01'))).toBe('2027-05-03');
    expect(day(payoutDay('2027-08-01'))).toBe('2027-08-02');
    expect(day(payoutDay('2026-10-01'))).toBe('2026-10-01');
    expect(payoutPeriod(at('2027-05-31T23:59:59Z'))).toBe('2027-05-01');
  });

  it('names the next one, today until the day is over', () => {
    expect(day(nextPayoutDay(at('2027-05-01T00:00:00Z')))).toBe('2027-05-03');
    expect(day(nextPayoutDay(at('2027-05-03T23:59:59Z')))).toBe('2027-05-03');
    expect(day(nextPayoutDay(at('2027-05-04T00:00:00Z'), '2027-05-01'))).toBe('2027-06-01');
    expect(day(nextPayoutDay(at('2026-12-25T12:00:00Z'), '2026-12-01'))).toBe('2027-01-01');
    // This month's batch is there already, or only last month's.
    expect(day(nextPayoutDay(at('2027-05-03T09:00:00Z'), '2027-05-01'))).toBe('2027-06-01');
    expect(day(nextPayoutDay(at('2027-05-03T09:00:00Z'), '2027-04-01'))).toBe('2027-05-03');
  });

  it('names the next working day for a month whose batch is late', () => {
    // Drafting was paused over its first days: the job makes it as soon as it runs again.
    expect(day(nextPayoutDay(at('2027-05-05T09:00:00Z'), '2027-04-01'))).toBe('2027-05-05');
    expect(day(nextPayoutDay(at('2027-05-08T09:00:00Z'), '2027-04-01'))).toBe('2027-05-10');
    expect(day(nextPayoutDay(at('2027-05-05T09:00:00Z')))).toBe('2027-05-05');
    // Sunday 31 January: no working day is left in the month.
    expect(day(nextPayoutDay(at('2027-01-31T09:00:00Z'), '2026-12-01'))).toBe('2027-02-01');
    expect(day(nextPayoutDay(at('2027-12-31T23:59:59Z'), '2027-12-01'))).toBe('2028-01-03');
  });

  it('counts working days, not days', () => {
    expect(isWorkingDay(at('2027-02-05T12:00:00Z'))).toBe(true);
    expect(isWorkingDay(at('2027-02-06T12:00:00Z'))).toBe(false);
    expect(isWorkingDay(at('2027-02-07T12:00:00Z'))).toBe(false);

    // From Monday 1 February: two weeks of five.
    expect(day(addWorkingDays(at('2027-02-01T06:30:00Z'), 10))).toBe('2027-02-15');
    expect(day(addWorkingDays(at('2027-02-05T23:00:00Z'), 1))).toBe('2027-02-08');
    expect(day(addWorkingDays(at('2027-02-06T00:00:00Z'), 0))).toBe('2027-02-06');

    expect(workingDaysSince(at('2027-02-01T06:30:00Z'), at('2027-02-01T23:00:00Z'))).toBe(0);
    expect(workingDaysSince(at('2027-02-05T06:30:00Z'), at('2027-02-07T23:00:00Z'))).toBe(0);
    expect(workingDaysSince(at('2027-02-01T06:30:00Z'), at('2027-02-15T00:00:00Z'))).toBe(10);
    for (const days of [0, 1, 4, 5, 6, 10, 23]) {
      for (const from of ['2027-02-01T00:00:00Z', '2027-02-05T12:00:00Z', '2027-02-06T23:59:59Z']) {
        expect(workingDaysSince(at(from), addWorkingDays(at(from), days))).toBe(days);
      }
    }
  });
});
