import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { bpsOf, rhu } from './rounding.js';

/** Independent reference: quotient plus one when the remainder is at least half the divisor. */
function referenceHalfUp(a: bigint, b: bigint): bigint {
  const quotient = a / b;
  const remainder = a % b;
  return 2n * remainder >= b ? quotient + 1n : quotient;
}

describe('rhu (plan 5.2)', () => {
  it('rounds exact halves up and everything else to the nearest cent', () => {
    expect(rhu(25n, 10n)).toBe(3n); // 2.5 -> 3
    expect(rhu(24n, 10n)).toBe(2n); // 2.4 -> 2
    expect(rhu(26n, 10n)).toBe(3n); // 2.6 -> 3
    expect(rhu(0n, 7n)).toBe(0n);
    expect(rhu(3255n * 10_000n, 100_000n)).toBe(326n); // SZR: 325.5 cents rounds up (plan 5.4)
    expect(rhu(8475n, 1000n)).toBe(8n);
  });

  it('matches a reference BigInt implementation on random inputs', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10n ** 18n }),
        fc.bigInt({ min: 1n, max: 10n ** 9n }),
        (a, b) => rhu(a, b) === referenceHalfUp(a, b),
      ),
      { numRuns: 5000 },
    );
  });

  it('is never more than half a cent away from the exact quotient', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10n ** 15n }),
        fc.bigInt({ min: 1n, max: 10n ** 6n }),
        (a, b) => {
          const diffTimesTwo = 2n * (rhu(a, b) * b - a);
          return diffTimesTwo <= b && diffTimesTwo > -b;
        },
      ),
    );
  });

  it('rejects a divisor that is not positive and a negative numerator', () => {
    expect(() => rhu(1n, 0n)).toThrow(RangeError);
    expect(() => rhu(1n, -5n)).toThrow(RangeError);
    expect(() => rhu(-1n, 5n)).toThrow(RangeError);
  });
});

describe('bpsOf', () => {
  it('computes the worked horror shares (plan 5.4)', () => {
    const n = 2540n; // $25.40
    expect(bpsOf(n, 3000n)).toBe(762n); // streamer $7.62
    expect(bpsOf(n, 500n)).toBe(127n); // platform or referrer $1.27
    expect(bpsOf(n, 5000n)).toBe(1270n); // boosted streamer $12.70
    expect(bpsOf(2999n, 1000n)).toBe(300n); // 10% code discount on $29.99
  });

  it('rejects basis points outside 0 to 10,000', () => {
    expect(() => bpsOf(100n, -1n)).toThrow(RangeError);
    expect(() => bpsOf(100n, 10_001n)).toThrow(RangeError);
  });
});
