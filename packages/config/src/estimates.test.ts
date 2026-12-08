import { describe, expect, it } from 'vitest';

import { CARD_FEE_ESTIMATE, estimatedCardFee, perSaleExample } from './estimates';
import { terms } from './terms';

describe('per-sale examples (plan 5.4, T20)', () => {
  it('uses the plan’s fee estimate, 4.9% + $0.27, rounded half-up', () => {
    expect(CARD_FEE_ESTIMATE).toEqual({ bps: 490, fixed_cents: 27 });
    expect(estimatedCardFee(2699n)).toBe(159n);
    expect(estimatedCardFee(899n)).toBe(71n);
    expect(estimatedCardFee(0n)).toBe(27n);
    expect(() => estimatedCardFee(-1n)).toThrow(RangeError);
  });

  it('gives every figure of the worked horror example', () => {
    expect(perSaleExample('horror')).toEqual({
      game: 'horror',
      listPriceCents: 2999n,
      buyerPaysCents: 2699n,
      feeCents: 159n,
      nCents: 2540n,
      streamerCents: 762n,
      boostedCents: 1270n,
    });
  });

  it('gives the other reference points: cozy and SZR at their placeholder prices', () => {
    expect(perSaleExample('cozy')).toMatchObject({
      buyerPaysCents: 899n,
      nCents: 828n,
      streamerCents: 248n,
    });
    // 325.5 cents rounds up.
    expect(perSaleExample('szr')).toMatchObject({
      buyerPaysCents: 1169n,
      nCents: 1085n,
      streamerCents: 326n,
    });
  });

  it('follows the terms it is given, and refuses a game it does not know', () => {
    const noDiscount = { ...terms, code_discount_bps: 0 };
    // Horror with no code: N $28.25 (plan 5.4).
    expect(perSaleExample('horror', noDiscount).nCents).toBe(2825n);
    expect(() => perSaleExample('chess')).toThrow('Unknown game "chess"');
    expect(() => perSaleExample('chess', noDiscount)).toThrow('Unknown game "chess"');
  });
});
