import { estimatedCardFee } from '@sp/config';
import { describe, expect, it } from 'vitest';

import { cardFeeCents, usCents, type BalanceTransactionFacts, type StripeFeeFacts } from './index';

const stripeFee = (amount: bigint, description = 'Stripe processing fees'): StripeFeeFacts => ({
  type: 'stripe_fee',
  description,
  amount,
});

const settled = (change: Partial<BalanceTransactionFacts> = {}): BalanceTransactionFacts => ({
  id: 'txn_1',
  type: 'charge',
  reportingCategory: 'charge',
  amount: 2699n,
  fee: 159n,
  net: 2540n,
  currency: 'usd',
  exchangeRate: null,
  fees: [stripeFee(159n)],
  sourceId: 'ch_1',
  createdAt: new Date('2027-10-01T09:00:00Z'),
  ...change,
});

describe('the card fee F of a payment (plan 5.2 step 4, P2)', () => {
  it('is what Stripe says it took, in cents', () => {
    expect(estimatedCardFee(2699n)).toBe(159n);
    expect(cardFeeCents(settled())).toBe(159n);
    // The extra for a card from abroad, listed on its own.
    expect(
      cardFeeCents(settled({ fees: [stripeFee(108n), stripeFee(40n, 'International card')] })),
    ).toBe(148n);
  });

  it('is not there yet while Stripe lists no fee of its own, which is not a fee of zero', () => {
    expect(cardFeeCents(settled({ fee: 0n, fees: [] }))).toBeNull();
    expect(
      cardFeeCents(settled({ fees: [{ type: 'tax', description: 'VAT', amount: 8n }] })),
    ).toBeNull();
    expect(cardFeeCents(settled({ fees: [stripeFee(0n)] }))).toBe(0n);
  });

  it('leaves VAT on the fee and the cost of changing currency to the company', () => {
    const fees = [
      stripeFee(584n),
      { type: 'tax', description: 'VAT on Stripe fees', amount: 29n },
      stripeFee(99n, 'Stripe currency conversion fee'),
      { type: 'application_fee', description: null, amount: 12n },
    ];
    const abroad = settled({
      currency: 'aed',
      exchangeRate: '3.6725',
      amount: 9912n,
      fee: 724n,
      fees,
    });
    expect(cardFeeCents(abroad)).toBe(159n);
  });

  it('comes back to cents at the rate Stripe used, and never without one', () => {
    const euros = settled({ currency: 'eur', exchangeRate: '0.92', fees: [stripeFee(146n)] });
    expect(cardFeeCents(euros)).toBe(159n);
    // Two parts are added up before anything is rounded.
    const parts = settled({
      currency: 'eur',
      exchangeRate: '0.92',
      fees: [stripeFee(73n), stripeFee(73n)],
    });
    expect(cardFeeCents(parts)).toBe(159n);
    expect(usCents(euros, -146n)).toBe(-159n);
    expect(usCents(settled(), -1500n)).toBe(-1500n);
    expect(() => cardFeeCents(settled({ currency: 'eur' }))).toThrow('no exchange rate');
  });
});
