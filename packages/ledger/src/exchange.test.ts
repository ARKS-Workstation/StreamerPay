import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { beforeExchange, decimalRatio } from './index';

describe('an exchange rate as a fraction (plan 5.2 step 4)', () => {
  it('reads what Stripe and JavaScript write, exactly', () => {
    const cases: [string, bigint, bigint][] = [
      ['1', 1n, 1n],
      ['3.6725', 36725n, 10_000n],
      ['0.85', 85n, 100n],
      ['10.50', 1050n, 100n],
      // `String()` of a very small or large number.
      ['6.6e-5', 66n, 1_000_000n],
      ['5e-7', 5n, 10_000_000n],
      ['1.5e+21', 15n * 10n ** 20n, 1n],
      ['12e2', 1200n, 1n],
    ];
    for (const [text, numerator, denominator] of cases) {
      expect(decimalRatio(text), text).toEqual({ numerator, denominator });
    }
  });

  it('refuses anything that is not a plain decimal number', () => {
    for (const text of [
      '',
      ' 1',
      '-1',
      '+1',
      '1.',
      '.5',
      '1,5',
      '0x10',
      'NaN',
      'Infinity',
      '1e999',
    ]) {
      expect(() => decimalRatio(text), text).toThrow(RangeError);
    }
  });

  it('brings a fee back to US cents, rounded half-up', () => {
    // $1.59 at 3.6725 dirhams is 583.9275 fils, which Stripe charges as 584.
    expect(beforeExchange(584n, '3.6725')).toBe(159n);
    // 0.92 euros for a dollar: 146.28 euro cents, charged as 146.
    expect(beforeExchange(146n, '0.92')).toBe(159n);
    // Yen have no smaller unit: 159 cents at 1.487 yen for a cent.
    expect(beforeExchange(236n, '1.487')).toBe(159n);
    // Exactly half a cent goes up.
    expect(beforeExchange(1n, '2')).toBe(1n);
    expect(beforeExchange(3n, '2')).toBe(2n);
    expect(beforeExchange(0n, '3.6725')).toBe(0n);
  });

  it('refuses a rate of zero and an amount below zero', () => {
    expect(() => beforeExchange(100n, '0')).toThrow(RangeError);
    expect(() => beforeExchange(100n, '0.000')).toThrow(RangeError);
    expect(() => beforeExchange(-1n, '1')).toThrow(RangeError);
  });

  it('gives back the cents that were converted, for any fee and any rate of one or more', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10_000_000n }),
        fc.integer({ min: 1_000_000, max: 2_000_000_000 }),
        (cents, millionths) => {
          const rate = `${Math.floor(millionths / 1_000_000)}.${String(millionths % 1_000_000).padStart(6, '0')}`;
          const settled = (2n * cents * BigInt(millionths) + 1_000_000n) / 2_000_000n;
          // Rounding the settled amount moves it by half a unit at most, which is half a cent or
          // less at such a rate; it reaches half a cent only where the rate is 1, which rounds nothing.
          expect(beforeExchange(settled, rate)).toBe(cents);
        },
      ),
    );
  });
});
