import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { type BuyerTraits, differentBuyers, salesToDifferentBuyers, sameBuyer } from './buyers';

/** A buyer who has nothing in common with anybody, unless said. */
let next = 0;
const buyer = (more: Partial<BuyerTraits> = {}): BuyerTraits => {
  next += 1;
  return {
    accountId: `account-${next}`,
    email: `${next}@buyer.test`,
    cardFingerprint: `card-${next}`,
    deviceHash: `device-${next}`,
    ...more,
  };
};

describe('different buyers (P30)', () => {
  it('takes two orders for one buyer’s when they share an account, a card, an address or a device', () => {
    const one = buyer();
    expect(sameBuyer(one, buyer())).toBe(false);
    expect(sameBuyer(one, buyer({ accountId: one.accountId }))).toBe(true);
    expect(sameBuyer(one, buyer({ email: one.email }))).toBe(true);
    expect(sameBuyer(one, buyer({ cardFingerprint: one.cardFingerprint }))).toBe(true);
    expect(sameBuyer(one, buyer({ deviceHash: one.deviceHash }))).toBe(true);
  });

  it('finds nothing in common in what neither order says', () => {
    const silent = { email: null, cardFingerprint: null, deviceHash: null };
    expect(sameBuyer(buyer(silent), buyer(silent))).toBe(false);
  });

  it('counts up to as many as are needed', () => {
    expect(differentBuyers([], 3)).toBe(0);
    expect(differentBuyers([buyer()], 3)).toBe(1);
    expect(differentBuyers([buyer(), buyer(), buyer(), buyer()], 3)).toBe(3);
    const maya = buyer();
    expect(differentBuyers([maya, buyer({ accountId: maya.accountId }), buyer()], 3)).toBe(2);
  });

  it('counts those who differ from each other, even when a third one ties them together', () => {
    const middle = buyer();
    const byCard = buyer({ cardFingerprint: middle.cardFingerprint });
    const byDevice = buyer({ deviceHash: middle.deviceHash });
    // Whoever comes first, the two at the ends are two buyers.
    expect(differentBuyers([middle, byCard, byDevice], 3)).toBe(2);
    expect(differentBuyers([byCard, middle, byDevice], 3)).toBe(2);
    expect(differentBuyers([byCard, byDevice, middle, buyer()], 3)).toBe(3);
  });

  it('agrees with trying every group of orders', () => {
    const few = (kind: string) => fc.option(fc.integer({ min: 1, max: 4 }).map((n) => kind + n));
    const orders = fc.array(
      fc.record({
        accountId: fc.integer({ min: 1, max: 6 }).map((n) => `account-${n}`),
        email: few('email-'),
        cardFingerprint: few('card-'),
        deviceHash: few('device-'),
      }),
      { maxLength: 8 },
    );
    fc.assert(
      fc.property(orders, fc.integer({ min: 1, max: 5 }), (list, enough) => {
        let most = 0;
        for (let group = 0; group < 2 ** list.length; group += 1) {
          const members = list.filter((_, i) => (group >> i) % 2 === 1);
          const apart = members.every((a, i) =>
            members.slice(i + 1).every((b) => !sameBuyer(a, b)),
          );
          if (apart) most = Math.max(most, members.length);
        }
        expect(differentBuyers(list, enough)).toBe(Math.min(most, enough));
      }),
      { numRuns: 500 },
    );
  });

  it('is quick for a streamer with thousands of buyers, and when they all share one device', () => {
    const many = Array.from({ length: 20_000 }, () => buyer());
    const farm = Array.from({ length: 3_000 }, () => buyer({ deviceHash: 'one-device' }));
    const started = performance.now();
    expect(differentBuyers(many, 3)).toBe(3);
    expect(differentBuyers(farm, 3)).toBe(1);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe('the sales to different buyers (P16)', () => {
  it('are all those of an account, and none of a second one of the same person', () => {
    const maya = buyer();
    const again = buyer({ accountId: maya.accountId });
    const herCard = buyer({ cardFingerprint: maya.cardFingerprint });
    const herPhone = buyer({ deviceHash: again.deviceHash });
    const noa = buyer();
    expect(salesToDifferentBuyers([maya, again, herCard, herPhone, noa])).toEqual([
      maya,
      again,
      noa,
    ]);
    // Whoever came first counts, whichever account that was.
    expect(salesToDifferentBuyers([herCard, maya, again, noa])).toEqual([herCard, again, noa]);
  });
});
