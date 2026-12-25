import { NOTICE_DAYS } from '@sp/config';
import { describe, expect, it } from 'vitest';

import {
  LICENCE_BREACHES,
  licenceEndsOn,
  licenceMayEnd,
  mayPauseLicence,
  objectionDue,
} from './licence-cases';

const DAY_MS = 24 * 60 * 60 * 1000;
const day = (at: Date, timeZone: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'short' }).format(at);

describe('the day that a licence ends (Game Licence 14.2)', () => {
  it('names a day that begins only after 14 whole days, wherever they live', () => {
    // The clocks furthest ahead of UTC and furthest behind it.
    for (const at of [
      '2027-01-04T00:00:00Z',
      '2027-01-04T09:59:59Z',
      '2027-01-04T10:00:00Z',
      '2027-01-04T10:00:01Z',
      '2027-01-04T23:59:59Z',
      '2028-02-20T12:00:00Z',
    ]) {
      const toldAt = new Date(at);
      const endsOn = licenceEndsOn(toldAt);
      const over = new Date(toldAt.getTime() + NOTICE_DAYS.licence * DAY_MS);
      expect(endsOn.toISOString()).toMatch(/T00:00:00\.000Z$/);
      // Their last moment is on the day before it, or on its very first moment.
      const last = new Date(over.getTime() - 1);
      expect(day(last, 'Pacific/Kiritimati') < day(endsOn, 'UTC')).toBe(true);
      // And no more than two days are added to make that true.
      expect(endsOn.getTime() - over.getTime()).toBeLessThan(2 * DAY_MS);
      // It ends once that day has begun in the far west, too, and not a moment before.
      const mayEnd = licenceMayEnd(endsOn);
      expect(day(mayEnd, 'Etc/GMT+12')).toBe(day(endsOn, 'UTC'));
      expect(day(new Date(mayEnd.getTime() - 1), 'Etc/GMT+12') < day(endsOn, 'UTC')).toBe(true);
    }
    expect(licenceEndsOn(new Date('2027-01-04T10:00:00Z'))).toEqual(new Date('2027-01-19'));
    expect(licenceEndsOn(new Date('2027-01-04T10:00:01Z'))).toEqual(new Date('2027-01-20'));
  });

  it('may be paused at once only where clause 14.4 says so', () => {
    expect(LICENCE_BREACHES.filter(mayPauseLicence)).toEqual(['copies', 'attack', 'fraud']);
  });

  it('gives us 14 days for an answer (14.3)', () => {
    expect(objectionDue(new Date('2027-01-04T10:00:00Z'))).toEqual(
      new Date('2027-01-18T10:00:00Z'),
    );
  });
});
