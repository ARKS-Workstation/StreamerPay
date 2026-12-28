import { describe, expect, it } from 'vitest';

import { emailDates } from './payout-bar';

describe('the dates of an email (design 4.3)', () => {
  // Long ago, so that the year is always there.
  const MIDNIGHT = new Date('2024-07-01T00:00:00Z');

  it('are the day that it was where the reader lives, by the time zone saved for them', () => {
    expect(emailDates('America/New_York').moment(MIDNIGHT)).toBe('Jun 30, 2024');
    expect(emailDates('Asia/Tokyo').moment(MIDNIGHT)).toBe('Jul 1, 2024');
  });

  it('are in UTC without one, and with one that nobody knows', () => {
    for (const zone of [null, 'Mars/Olympus']) {
      expect(emailDates(zone).moment(MIDNIGHT), String(zone)).toBe('Jul 1, 2024');
    }
  });

  it('leave a day of the calendar as it is, such as that of a batch', () => {
    expect(emailDates('America/New_York').day(MIDNIGHT)).toBe('Jul 1, 2024');
  });
});
