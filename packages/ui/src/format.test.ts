import { describe, expect, it } from 'vitest';

import {
  formatDate,
  formatMoney,
  formatSize,
  formatTime,
  formatUserCode,
  knownTimeZone,
  localeFromAcceptLanguage,
  timeZoneFromCookie,
} from './format';

const MINUS = '−';

describe('money from integer cents (design 4.3)', () => {
  it('shows dollars with two decimals and thousands separators', () => {
    expect(formatMoney(120_450n)).toBe('$1,204.50');
    expect(formatMoney(762n)).toBe('$7.62');
    expect(formatMoney(1n)).toBe('$0.01');
    expect(formatMoney(0n)).toBe('$0.00');
    expect(formatMoney(100_000_000n)).toBe('$1,000,000.00');
  });

  it('never rounds through a float, however large the amount', () => {
    // 2^53 + 1 cents: a float would lose the last cent.
    expect(formatMoney(9_007_199_254_740_993n)).toBe('$90,071,992,547,409.93');
  });

  it('shows a negative amount with a true minus in the UI and a hyphen in plain text', () => {
    expect(formatMoney(-420n)).toBe(`${MINUS}$4.20`);
    expect(formatMoney(-420n, { plain: true })).toBe('-$4.20');
    expect(formatMoney(-120_450n)).toBe(`${MINUS}$1,204.50`);
  });

  it('signs a delta, except zero', () => {
    expect(formatMoney(762n, { delta: true })).toBe('+$7.62');
    expect(formatMoney(-762n, { delta: true })).toBe(`${MINUS}$7.62`);
    expect(formatMoney(-762n, { delta: true, plain: true })).toBe('-$7.62');
    expect(formatMoney(0n, { delta: true })).toBe('$0.00');
  });
});

describe('dates in the reader’s locale and time zone (design 4.3)', () => {
  const now = new Date('2026-06-01T12:00:00Z');
  const date = new Date('2027-01-12T15:00:00Z');

  it('shows the month as a word, in the en-US and en-GB forms', () => {
    expect(formatDate(date, { locale: 'en-US', timeZone: 'UTC', now })).toBe('Jan 12, 2027');
    expect(formatDate(date, { locale: 'en-GB', timeZone: 'UTC', now })).toBe('12 Jan 2027');
  });

  it('drops the year when it is the current one', () => {
    const inYear = new Date('2027-03-01T12:00:00Z');
    expect(formatDate(date, { locale: 'en-GB', timeZone: 'UTC', now: inYear })).toBe('12 Jan');
    expect(formatDate(date, { locale: 'en-US', timeZone: 'UTC', now: inYear })).toBe('Jan 12');
  });

  it('dates a moment by the reader’s zone, not UTC', () => {
    // 03:00 UTC on 12 Jan is still the evening of 11 Jan in Los Angeles.
    const early = new Date('2027-01-12T03:00:00Z');
    expect(formatDate(early, { locale: 'en-GB', timeZone: 'UTC', now })).toBe('12 Jan 2027');
    expect(formatDate(early, { locale: 'en-GB', timeZone: 'America/Los_Angeles', now })).toBe(
      '11 Jan 2027',
    );
    // And the year turns by the reader's zone too: New Year's Eve in Los Angeles is
    // already the next year in UTC.
    const newYear = new Date('2028-01-01T02:00:00Z');
    const inLa = {
      locale: 'en-US',
      timeZone: 'America/Los_Angeles',
      now: new Date('2027-12-31T20:00:00Z'),
    };
    expect(formatDate(newYear, inLa)).toBe('Dec 31');
  });

  it('shows the time of day the way the reader reads it, where the reader is', () => {
    const at = new Date('2027-01-12T15:05:00Z');
    // A narrow space may stand before PM.
    expect(formatTime(at, { locale: 'en-US', timeZone: 'UTC' })).toMatch(/^3:05\sPM$/);
    expect(formatTime(at, { locale: 'en-GB', timeZone: 'UTC' })).toBe('15:05');
    expect(formatTime(at, { locale: 'en-GB', timeZone: 'Asia/Dubai' })).toBe('19:05');
  });

  it('reads the locale from the first Accept-Language entry, else en-US', () => {
    expect(localeFromAcceptLanguage('en-GB,en;q=0.9,sv;q=0.8')).toBe('en-GB');
    expect(localeFromAcceptLanguage('sv-SE;q=0.9')).toBe('sv-SE');
    expect(localeFromAcceptLanguage('en-gb')).toBe('en-GB');
    for (const header of [undefined, null, '', '*', 'not a tag!', 'x'.repeat(60)]) {
      expect(localeFromAcceptLanguage(header)).toBe('en-US');
    }
  });

  it('reads the time zone from the tz cookie, else UTC', () => {
    expect(timeZoneFromCookie('Europe/Stockholm')).toBe('Europe/Stockholm');
    expect(timeZoneFromCookie('America/Los_Angeles')).toBe('America/Los_Angeles');
    for (const value of [
      undefined,
      '',
      'Mars/Olympus',
      'Europe/Stockholm; x=1',
      '../etc',
      'a'.repeat(70),
    ]) {
      expect(timeZoneFromCookie(value)).toBe('UTC');
      // A rule that depends on it must know that nobody said.
      expect(knownTimeZone(value)).toBeNull();
    }
    expect(knownTimeZone('UTC')).toBe('UTC');
  });
});

describe('the size of a download', () => {
  it('is in the unit that people know, with a decimal from a gigabyte on', () => {
    expect(formatSize(5_368_709_120)).toBe('5.4 GB');
    expect(formatSize(1_000_000_000)).toBe('1.0 GB');
    expect(formatSize(999_400_000)).toBe('999 MB');
    expect(formatSize(82_345_678)).toBe('82 MB');
    expect(formatSize(1)).toBe('1 MB');
  });
});

describe('activation user codes (design 4.3)', () => {
  it('shows two groups of four', () => {
    expect(formatUserCode('wdjbmjht')).toBe('WDJB-MJHT');
    expect(formatUserCode('WDJB-MJHT')).toBe('WDJB-MJHT');
  });
});
