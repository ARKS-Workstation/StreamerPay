import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { payoutBar, salesToPayout, type PayoutProgress } from './payout-bar';

/** Before the first payout, with nothing sold yet. */
const NEW: PayoutProgress = {
  minimumCents: 2500n,
  clearedCents: 0n,
  pendingCents: 0n,
  sells: null,
  first: { buyers: 0, byHand: false, oldEnoughOn: null },
  nextBatch: new Date('2027-02-01T00:00:00Z'),
  batch: null,
  onHold: false,
  payTo: 'their bank',
};
/** `sales` of the horror game, at what it brings (plan 5.4). */
const horror = (sales: number, cents = 762n * BigInt(sales)) => ({
  title: 'Night Shift',
  sales,
  cents,
});
const buyers = (count: number, oldEnoughOn: Date | null = null) => ({
  buyers: count,
  byHand: false,
  oldEnoughOn,
});
/** After the first payout. */
const PAID: PayoutProgress = { ...NEW, minimumCents: 5000n, first: null, sells: horror(4) };

const iso = (date: Date) => date.toISOString().slice(0, 10);
const dates = { moment: (at: Date) => `~${iso(at)}`, day: iso };
const bar = (some: Partial<PayoutProgress>, of = NEW) => payoutBar({ ...of, ...some }, dates);
const label = (some: Partial<PayoutProgress>, of = NEW) => bar(some, of).label;

describe('the payout bar before the first payout (plan 9.10)', () => {
  it('waits for the first sale', () => {
    expect(bar({})).toEqual({
      ...{ label: 'Your first sale starts this bar.', facts: [], cleared: 0, total: 0 },
    });
  });

  it('says how many more sales it takes, at what theirs bring on average', () => {
    const oldEnoughOn = new Date('2027-01-12T10:00:00Z');
    // $7.62 so far: $17.38 more, and three sales at $7.62 make $22.86.
    expect(bar({ pendingCents: 762n, sells: horror(1), first: buyers(1, oldEnoughOn) })).toEqual({
      label: '3 more Night Shift sales to your payout',
      facts: ['1 of 3 different buyers', 'oldest sale turns 30 days on ~2027-01-12'],
      ...{ cleared: 0, total: 30 },
    });
    // Two games' prices in one average, and a cent that is missing takes a sale.
    expect(label({ clearedCents: 2499n, sells: horror(6, 2499n), first: buyers(3) })).toBe(
      '1 more Night Shift sale to your payout',
    );
  });

  it('says how many more buyers it takes when that is more', () => {
    // $22.86 of one buyer: one more sale for the amount, two more buyers.
    expect(bar({ clearedCents: 2286n, sells: horror(3), first: buyers(1) })).toEqual({
      label: '2 more Night Shift sales to your payout',
      facts: ['1 of 3 different buyers'],
      ...{ cleared: 91, total: 91 },
    });
    // The amount is there, and the third buyer is not.
    expect(label({ clearedCents: 9000n, sells: horror(12), first: buyers(2) })).toBe(
      '1 more Night Shift sale to your payout',
    );
    // Three buyers are all it takes, so nothing is said of them any more.
    expect(bar({ clearedCents: 744n, sells: horror(3, 744n), first: buyers(3) })).toMatchObject({
      ...{ label: '8 more Night Shift sales to your payout', facts: [] },
    });
    // A founder looked at the sales by hand: their number no longer matters, and is not shown.
    const byHand = { buyers: 1, byHand: true, oldEnoughOn: null };
    expect(bar({ clearedCents: 2286n, sells: horror(3), first: byHand })).toMatchObject({
      ...{ label: '1 more Night Shift sale to your payout', facts: [] },
    });
  });

  it('is there at exactly $25 from exactly 3 buyers, and not a cent earlier', () => {
    const at = (clearedCents: bigint, of = 3) =>
      salesToPayout({ ...NEW, clearedCents, sells: horror(4), first: buyers(of) });
    expect([at(2499n), at(2500n), at(2500n, 2), at(2501n)]).toEqual([1, 0, 1, 0]);
    expect(bar({ clearedCents: 2499n, sells: horror(4), first: buyers(3) }).cleared).toBe(99);
    expect(bar({ clearedCents: 2500n, sells: horror(4), first: buyers(3) }).cleared).toBe(100);
  });

  it('names the batch that pays them, once there is one', () => {
    const oldEnoughOn = new Date('2027-02-20T10:00:00Z');
    const enough = { clearedCents: 1500n, pendingCents: 1300n, sells: horror(4) };
    const first = buyers(3, oldEnoughOn);
    const batch = new Date('2027-03-01T00:00:00Z');
    expect(bar({ ...enough, first, batch })).toEqual({
      ...{ label: 'You’re in the 2027-03-01 batch', facts: [], cleared: 60, total: 112 },
    });
    // Not without somewhere to send it, or while we still look at where that is.
    for (const payTo of ['nowhere', 'sent back'] as const) {
      expect(label({ ...enough, first, batch, payTo })).toBe(
        'You’re set for the 2027-03-01 batch once we have your bank details',
      );
    }
    expect(label({ ...enough, first, batch, payTo: 'being checked' })).toBe(
      'You have enough for a payout',
    );
    // Enough, and something else is in the way: a check that has not begun to show.
    expect(label({ ...enough, first })).toBe('You have enough for a payout');
  });

  it('counts what only their shares in others’ sales bring, without a number of sales', () => {
    expect(bar({ clearedCents: 381n, first: buyers(1) })).toEqual({
      ...{ label: 'On the way to your payout', facts: [], cleared: 15, total: 15 },
    });
    expect(salesToPayout({ ...NEW, clearedCents: 381n, first: buyers(1) })).toBeNull();
    // Only a buyer is missing: no game to name, and still no number that would be too small.
    expect(label({ clearedCents: 2600n, first: buyers(2) })).toBe('On the way to your payout');
  });
});

describe('the payout bar after the first payout', () => {
  it('measures against $50, and names the next batch', () => {
    expect(bar({ clearedCents: 1524n, pendingCents: 762n }, PAID)).toEqual({
      label: '4 more Night Shift sales to your payout',
      facts: ['next batch 2027-02-01'],
      ...{ cleared: 30, total: 45 },
    });
    // Nothing since the payout: 5,000 / 762 is a little under 7.
    expect(bar({}, PAID)).toMatchObject({
      ...{ label: '7 more Night Shift sales to your payout', cleared: 0, total: 0 },
    });
  });

  it('is there at exactly $50', () => {
    const at = (clearedCents: bigint) => salesToPayout({ ...PAID, clearedCents });
    expect([at(4999n), at(5000n)]).toEqual([1, 0]);
    const batch = new Date('2027-02-01T00:00:00Z');
    expect(bar({ clearedCents: 5000n, batch }, PAID)).toEqual({
      ...{ label: 'You’re in the 2027-02-01 batch', facts: [], cleared: 100, total: 100 },
    });
  });

  it('starts below zero after a refund of what was paid', () => {
    expect(bar({ clearedCents: -762n, pendingCents: 1524n }, PAID)).toMatchObject({
      ...{ label: '6 more Night Shift sales to your payout', cleared: 0, total: 15 },
    });
    expect(bar({ clearedCents: -762n }, PAID)).toMatchObject({ cleared: 0, total: 0 });
  });

  it('says that payouts are on hold before anything else', () => {
    const batch = new Date('2027-02-01T00:00:00Z');
    expect(label({ clearedCents: 9000n, batch, onHold: true }, PAID)).toBe(
      'Your payouts are on hold',
    );
    expect(label({ onHold: true })).toBe('Your payouts are on hold');
  });
});

describe('the numbers of the bar', () => {
  const cents = (max: number, min = 0) => fc.integer({ min, max }).map(BigInt);

  it('come to enough with that many more average sales, and not with one fewer', () => {
    fc.assert(
      fc.property(
        fc.record({
          clearedCents: cents(9_000, -9_000),
          pendingCents: cents(9_000),
          sales: fc.integer({ min: 1, max: 500 }),
          each: cents(4_000, 1),
          buyers: fc.option(fc.integer({ min: 0, max: 3 }), { nil: null }),
        }),
        ({ clearedCents, pendingCents, sales, each, buyers: count }) => {
          const progress: PayoutProgress = {
            ...(count === null ? PAID : { ...NEW, first: buyers(count) }),
            ...{ clearedCents, pendingCents },
            sells: horror(sales, each * BigInt(sales)),
          };
          const needed = salesToPayout(progress) ?? -1;
          const enough = (more: number) =>
            clearedCents + pendingCents + each * BigInt(more) >= progress.minimumCents &&
            (count ?? 3) + more >= 3;
          expect(enough(needed)).toBe(true);
          if (needed > 0) expect(enough(needed - 1)).toBe(false);
          const { cleared, total } = payoutBar(progress, dates);
          expect(cleared).toBeLessThanOrEqual(total);
          expect(total >= 100).toBe(clearedCents + pendingCents >= progress.minimumCents);
        },
      ),
      { numRuns: 1_000 },
    );
  });

  it('never put an amount in the words', () => {
    fc.assert(
      fc.property(cents(9_000, -9_000), cents(9_000), (clearedCents, pendingCents) => {
        for (const of of [{ ...NEW, sells: horror(2), first: buyers(2) }, PAID]) {
          const { label: words, facts } = bar({ clearedCents, pendingCents }, of);
          expect([words, ...facts].join(' ')).not.toMatch(/\$|\d\.\d/);
        }
      }),
    );
  });
});
