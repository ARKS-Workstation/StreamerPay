import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  allocate,
  boostTopUp,
  discountedPrice,
  distributableAmount,
  sumLines,
  type AllocationLine,
  type Attribution,
  type SplitRates,
} from './allocation.js';
import { bpsOf } from './rounding.js';

/** The agreed rates (plan section 2: T16, T17, T18). */
const RATES: SplitRates = {
  creator_bps: 3000n,
  platform_bps: 500n,
  referral_bps: 500n,
  boost_creator_bps: 5000n,
};

/** The plan's illustrative card fee for the worked examples: 4.9% + $0.27 (plan 5.4). */
const estimatedFee = (price: bigint) => bpsOf(price, 490n) + 27n;

function amountsByAccount(lines: AllocationLine[]): Record<string, bigint> {
  const totals: Record<string, bigint> = { creator: 0n, referrer: 0n, platform: 0n, publisher: 0n };
  for (const l of lines) totals[l.account] = (totals[l.account] ?? 0n) + l.amount;
  return totals;
}

function posted(n: bigint, attribution: Attribution, referred: boolean): AllocationLine[] {
  const result = allocate({ n, attribution, referred, rates: RATES });
  if (result.kind !== 'post') throw new Error(`expected lines, got ${result.kind}`);
  return result.lines;
}

/** The streamer's and publisher's totals after a boost top-up, as plan 5.4 lists them. */
function withBoost(n: bigint, referred: boolean): Record<string, bigint> {
  const sale = posted(n, 'credited', referred);
  const commission = sale.find((l) => l.line === 'commission')?.amount ?? 0n;
  return amountsByAccount([...sale, ...boostTopUp(n, commission, RATES)]);
}

describe('allocation (plan 5.2-5.4)', () => {
  it('AT-01 reproduces the worked horror table to the cent', () => {
    const list = 2999n;
    const price = discountedPrice(list, 1000n);
    expect(price).toBe(2699n);
    expect(estimatedFee(price)).toBe(159n);
    const n = distributableAmount(price, 0n, estimatedFee(price));
    expect(n).toBe(2540n);

    const groupKeeps = (t: Record<string, bigint>) => (t.platform ?? 0n) + (t.publisher ?? 0n);

    const normal = amountsByAccount(posted(n, 'credited', false));
    expect(normal).toEqual({ creator: 762n, referrer: 0n, platform: 127n, publisher: 1651n });
    expect(groupKeeps(normal)).toBe(1778n);

    const referred = amountsByAccount(posted(n, 'credited', true));
    expect(referred).toEqual({ creator: 762n, referrer: 127n, platform: 0n, publisher: 1651n });
    expect(groupKeeps(referred)).toBe(1651n);

    const boosted = withBoost(n, false);
    expect(boosted).toEqual({ creator: 1270n, referrer: 0n, platform: 127n, publisher: 1143n });
    expect(groupKeeps(boosted)).toBe(1270n);

    const boostedReferred = withBoost(n, true);
    expect(boostedReferred).toEqual({
      creator: 1270n,
      referrer: 127n,
      platform: 0n,
      publisher: 1143n,
    });
    expect(groupKeeps(boostedReferred)).toBe(1143n);

    const commission = 762n;
    expect(boostTopUp(n, commission, RATES)[0]?.amount).toBe(508n); // the $5.08 top-up
  });

  it('AT-01 reproduces the cozy, SZR and no-code examples to the cent', () => {
    const cozyPrice = discountedPrice(999n, 1000n);
    const cozyN = distributableAmount(cozyPrice, 0n, estimatedFee(cozyPrice));
    expect([cozyPrice, cozyN]).toEqual([899n, 828n]);
    const cozy = amountsByAccount(posted(cozyN, 'credited', false));
    expect(cozy.creator).toBe(248n);
    expect((cozy.platform ?? 0n) + (cozy.publisher ?? 0n)).toBe(580n);

    const szrPrice = discountedPrice(1299n, 1000n);
    const szrN = distributableAmount(szrPrice, 0n, estimatedFee(szrPrice));
    expect([szrPrice, szrN]).toEqual([1169n, 1085n]);
    const szr = amountsByAccount(posted(szrN, 'credited', false));
    expect(szr.creator).toBe(326n); // 325.5 cents rounds up
    expect((szr.platform ?? 0n) + (szr.publisher ?? 0n)).toBe(759n);

    const noCodeN = distributableAmount(2999n, 0n, estimatedFee(2999n));
    expect(noCodeN).toBe(2825n);
    const noCode = amountsByAccount(posted(noCodeN, 'no_code', false));
    expect(noCode.creator).toBe(0n);
    expect(noCode.referrer).toBe(0n);
    expect((noCode.platform ?? 0n) + (noCode.publisher ?? 0n)).toBe(2825n);
  });

  it('AT-02 lines sum to N, nothing is negative, and the boosted total is rhu(N x 5000) for every case', () => {
    const cases: [Attribution, boolean][] = [
      ['credited', false],
      ['credited', true],
      ['self_purchase', false],
      ['self_purchase', true],
      ['no_code', false],
      ['no_code', true],
    ];
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 10_000_000n }), // 1 cent to $100,000
        fc.constantFrom(...cases),
        fc.boolean(),
        (n, [attribution, referred], boost) => {
          const sale = posted(n, attribution, referred);
          if (sumLines(sale) !== n) return false;
          let all = sale;
          if (boost && attribution === 'credited') {
            const commission = sale.find((l) => l.line === 'commission')?.amount ?? -1n;
            const topUp = boostTopUp(n, commission, RATES);
            if (sumLines(topUp) !== 0n) return false;
            all = [...sale, ...topUp];
            if (amountsByAccount(all).creator !== bpsOf(n, 5000n)) return false;
          }
          const totals = amountsByAccount(all);
          return Object.values(totals).every((v) => v >= 0n);
        },
      ),
      { numRuns: 20_000 },
    );
  });

  it('AT-03 at N = $8.01 the boosted streamer total is $4.01', () => {
    const sale = posted(801n, 'credited', false);
    const commission = sale.find((l) => l.line === 'commission')?.amount ?? 0n;
    expect(commission).toBe(240n);
    const topUp = boostTopUp(801n, commission, RATES);
    expect(topUp[0]?.amount).toBe(161n);
    expect(commission + (topUp[0]?.amount ?? 0n)).toBe(401n);
  });

  it('gives no streamer or referrer line on self-purchases and orders with no code', () => {
    for (const attribution of ['self_purchase', 'no_code'] as const) {
      const lines = posted(2540n, attribution, true);
      expect(lines.map((l) => l.account)).toEqual(['platform', 'publisher']);
      expect(amountsByAccount(lines)).toEqual({
        creator: 0n,
        referrer: 0n,
        platform: 127n,
        publisher: 2413n,
      });
    }
  });

  it('marks the referral line as computed from the commission (one level, plan 5.2)', () => {
    const lines = posted(2540n, 'credited', true);
    const referral = lines.find((l) => l.line === 'referral');
    expect(referral).toEqual({
      account: 'referrer',
      line: 'referral',
      amount: 127n,
      source: 'commission',
    });
    expect(lines.filter((l) => l.account === 'referrer')).toHaveLength(1);
  });

  it('posts nothing and flags the order when N is zero or less', () => {
    for (const n of [0n, -1n, -2540n]) {
      expect(allocate({ n, attribution: 'credited', referred: false, rates: RATES })).toEqual({
        kind: 'flag',
        reason: 'non_positive_n',
      });
    }
  });

  it('posts nothing for a free review copy', () => {
    expect(allocate({ n: 0n, attribution: 'free_copy', referred: false, rates: RATES })).toEqual({
      kind: 'none',
      reason: 'free_copy',
    });
  });

  it('refuses a boost computed from the wrong commission or rates that exceed N', () => {
    expect(() => boostTopUp(2540n, 700n, RATES)).toThrow(RangeError);
    expect(() => boostTopUp(0n, 0n, RATES)).toThrow(RangeError);
    expect(() =>
      allocate({
        n: 100n,
        attribution: 'credited',
        referred: false,
        rates: { ...RATES, boost_creator_bps: 9600n },
      }),
    ).toThrow(RangeError);
  });

  it('computes N and the discounted price', () => {
    expect(distributableAmount(2969n, 270n, 159n)).toBe(2540n);
    expect(() => distributableAmount(100n, -1n, 0n)).toThrow(RangeError);
    expect(discountedPrice(1n, 1000n)).toBe(1n); // 0.1 cent rounds to no discount
  });
});
