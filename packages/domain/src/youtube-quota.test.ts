import { describe, expect, it } from 'vitest';

import { nextQuotaDay, quotaDay } from './youtube-quota';

describe('YouTube’s quota day (plan 10.2)', () => {
  it.each([
    // Eight hours behind in winter.
    ['2026-12-24T07:59:59.999Z', '2026-12-23', '2026-12-24T08:00:00.000Z'],
    ['2026-12-24T08:00:00.000Z', '2026-12-24', '2026-12-25T08:00:00.000Z'],
    // Seven in summer.
    ['2026-07-01T06:30:00.000Z', '2026-06-30', '2026-07-01T07:00:00.000Z'],
    ['2026-07-01T07:00:00.000Z', '2026-07-01', '2026-07-02T07:00:00.000Z'],
    // The days the clocks change have 23 hours, and 25.
    ['2027-03-14T08:00:00.000Z', '2027-03-14', '2027-03-15T07:00:00.000Z'],
    ['2026-11-01T07:00:00.000Z', '2026-11-01', '2026-11-02T08:00:00.000Z'],
    ['2026-12-31T20:00:00.000Z', '2026-12-31', '2027-01-01T08:00:00.000Z'],
  ])('at %s is %s, until %s', (at, day, next) => {
    expect(quotaDay(new Date(at))).toBe(day);
    expect(nextQuotaDay(new Date(at)).toISOString()).toBe(next);
  });
});
