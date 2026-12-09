import { checkDraft } from '@sp/emails';
import { copyProblems } from '@sp/ui';
import { describe, expect, it } from 'vitest';

import { MONEY_PITCH, moneyPitch } from './storefront/pitch';

/** The storefront's money pitch (design 9.4, T20, plan 11.5). */
describe('the storefront pitch', () => {
  it('says the share with its qualifier and the horror example, every figure from config', () => {
    expect(moneyPitch()).toBe(
      'Get 30% of each sale after sales tax and card fees. On our horror game that’s about $7.62 a copy. Free to join.',
    );
    expect(copyProblems(moneyPitch())).toEqual([]);
    // The template itself holds no figure: each one is a slot the terms fill.
    expect(checkDraft(MONEY_PITCH, { ourHosts: ['streamerpay.example'] })).toEqual([]);
  });
});
