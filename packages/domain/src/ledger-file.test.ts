import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { parseCsv } from './csv';
import {
  dayOf,
  decimalDollars,
  lastMonth,
  LEDGER_AMOUNTS,
  nextDay,
  postingsHeading,
  postingsLine,
  startOfDay,
  totalsHeading,
  totalsLine,
  type LedgerAmounts,
} from './ledger-file';

const amounts: LedgerAmounts = {
  ...{ charged: 2949n, tax: 250n, cardFees: 159n, refunds: -2949n, disputes: 0n },
  ...{ commission: 762n, boosts: 508n, referrals: 127n, publisher: 1143n, platform: 0n },
  costs: -5n,
};
const numbers = [
  ...['29.49', '2.50', '1.59', '-29.49', '0.00', '7.62', '5.08', '1.27', '11.43', '0.00', '-0.05'],
];
const cells = (text: string) => parseCsv(text)[0]?.fields;

describe('the ledger as a file (plan 5.7)', () => {
  it('writes cents as exact dollars, however many there are', () => {
    for (const [cents, dollars] of [
      [0n, '0.00'],
      [5n, '0.05'],
      [-5n, '-0.05'],
      [100n, '1.00'],
      [-101n, '-1.01'],
      [123_456_789_012_345_678n, '1234567890123456.78'],
    ] as const) {
      expect(decimalDollars(cents)).toBe(dollars);
    }
    fc.assert(
      fc.property(fc.bigInt({ min: -(2n ** 63n), max: 2n ** 63n }), (cents) => {
        const [, sign = '', whole = '', part = ''] =
          /^(-?)(\d+)\.(\d\d)$/.exec(decimalDollars(cents)) ?? [];
        return BigInt(`${sign}${whole}${part}`) === cents;
      }),
    );
  });

  it('has a heading for every amount, and each amount under its own', () => {
    const heading = cells(totalsHeading()) ?? [];
    expect(heading).toEqual([
      ...['From', 'To', 'Publisher', 'Gross charged (USD)', 'Sales tax (USD)', 'Card fees (USD)'],
      ...['Refunds (USD)', 'Disputes (USD)', 'Streamer commission (USD)', 'Launch boosts (USD)'],
      ...['Referral shares (USD)', 'Publisher share (USD)', 'Platform share (USD)'],
      'Company costs (USD)',
    ]);
    expect(heading).toHaveLength(3 + LEDGER_AMOUNTS.length);
    const range = { from: '2027-01-01', to: '2027-01-31' };
    expect(cells(totalsLine(range, { publisher: 'Founding group', amounts }))).toEqual([
      ...['2027-01-01', '2027-01-31', 'Founding group'],
      ...numbers,
    ]);
    const line = postingsLine({
      ...{ at: new Date('2027-01-04T20:00:05.123Z'), what: 'Sale', publisher: 'Founding group' },
      ...{ game: 'Horror', orderId: 'an-order', reference: 'pi_1', amounts },
    });
    expect(cells(postingsHeading())).toHaveLength(6 + LEDGER_AMOUNTS.length);
    expect(cells(line)).toEqual([
      ...['2027-01-04 20:00:05', 'Sale', 'Founding group', 'Horror', 'an-order', 'pi_1'],
      ...numbers,
    ]);
    expect(line.endsWith('\r\n')).toBe(true);
    // Read as UTF-8 by a spreadsheet.
    expect(totalsHeading().startsWith('\uFEFF')).toBe(true);
    expect(postingsHeading().startsWith('\uFEFF')).toBe(true);
  });

  it('leaves empty what a cost of ours has not', () => {
    const line = postingsLine({
      ...{ at: new Date('2027-01-04T20:00:05Z'), what: 'Bank fee', publisher: null, game: null },
      ...{ orderId: null, reference: null, amounts },
    });
    expect(cells(line)?.slice(0, 6)).toEqual(['2027-01-04 20:00:05', 'Bank fee', '', '', '', '']);
  });

  it('lets no name run as a formula, or add cells of its own', () => {
    const named = (publisher: string) =>
      totalsLine({ from: '2027-01-01', to: '2027-01-31' }, { publisher, amounts });
    for (const name of [
      '=HYPERLINK("https://x.example","A")',
      '+1',
      '-1+2',
      '@SUM(A1)',
      '\t=1+1',
    ]) {
      expect(cells(named(name))?.[2]).toBe(`'${name.trim()}`);
    }
    expect(cells(named('A, "B"\r\nC;D\tE'))?.[2]).toBe('A, "B" C D E');
    expect(cells(named('A, "B"\r\nC;D\tE'))).toHaveLength(3 + LEDGER_AMOUNTS.length);
    // An amount below zero is a number all the same.
    expect(named('x').split(',')[6]).toBe('-29.49');
  });

  it('knows a day from what is none', () => {
    expect(startOfDay('2027-02-28')).toEqual(new Date('2027-02-28T00:00:00Z'));
    for (const no of [
      '2027-02-30',
      '2027-2-3',
      '2027-13-01',
      '',
      'today',
      '2027-02-28T00:00:00Z',
    ]) {
      expect(startOfDay(no)).toBeNull();
    }
    expect(dayOf(nextDay(new Date('2028-02-28T00:00:00Z')))).toBe('2028-02-29');
    expect(lastMonth(new Date('2027-01-04T10:00:00Z'))).toEqual({
      ...{ from: '2026-12-01', to: '2026-12-31' },
    });
    expect(lastMonth(new Date('2028-03-31T23:59:00Z'))).toEqual({
      ...{ from: '2028-02-01', to: '2028-02-29' },
    });
  });
});
