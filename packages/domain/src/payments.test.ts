import { estimatedCardFee } from '@sp/config';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  cardFeeCents,
  allOfPayment,
  disputeFeesCents,
  takenCents,
  usCents,
  type BalanceTransactionFacts,
  type DisputeFacts,
  type StripeFeeFacts,
} from './index';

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
    // But nothing is nothing, and where no money was changed Stripe names no rate.
    expect(usCents(settled({ currency: 'eur' }), 0n)).toBe(0n);
  });
});

describe('what the bank has of a disputed payment (plan 5.5)', () => {
  const dispute = (amountCents: bigint, transactions: BalanceTransactionFacts[]): DisputeFacts => ({
    ...{ id: 'du_1', paymentIntentId: 'pi_1', chargeId: 'ch_1', amountCents, currency: 'usd' },
    ...{ status: 'needs_response', reason: 'fraudulent', answerBy: null, transactions },
    createdAt: new Date('2027-10-01T09:00:00Z'),
  });
  const moved = (amount: bigint) => settled({ type: 'adjustment', amount });

  it('is what it took, less what it gave back, whatever the fees were', () => {
    expect(takenCents(dispute(2699n, []))).toBe(0n);
    expect(takenCents(dispute(2699n, [moved(-2699n)]))).toBe(2699n);
    expect(takenCents(dispute(2699n, [moved(-2699n), moved(2699n)]))).toBe(0n);
    // Opened again after we had won.
    expect(takenCents(dispute(2699n, [moved(-2699n), moved(2699n), moved(-2699n)]))).toBe(2699n);
    // Every cent counts in our own currency.
    expect(takenCents(dispute(1n, [moved(-1n)]))).toBe(1n);
    expect(takenCents(dispute(2699n, [moved(-2699n), moved(2698n)]))).toBe(1n);
  });

  it('is the same for an account in another currency, whose rate is another one each day', () => {
    // What a dollar is in it, in ten thousandths: from half a unit up, as pounds and yen are.
    const rates = fc.integer({ min: 5_100, max: 1_600_000 });
    fc.assert(
      fc.property(fc.integer({ min: 5, max: 9_000 }), rates, rates, rates, (cents, ...days) => {
        const [first, second, third] = days.map((rate, i) => {
          const amount = BigInt(Math.round((cents * rate) / 10_000)) * (i === 1 ? 1n : -1n);
          const exchangeRate = (rate / 10_000).toFixed(4);
          return settled({ type: 'adjustment', amount, currency: 'aed', exchangeRate });
        });
        if (!first || !second || !third) throw new Error('three days');
        const all = BigInt(cents);
        expect(takenCents(dispute(all, [first]))).toBe(all);
        expect(takenCents(dispute(all, [first, second]))).toBe(0n);
        expect(takenCents(dispute(all, [first, second, third]))).toBe(all);
      }),
    );
  });

  it('and what Stripe took for it, though the fee for our answer has no rate of its own (6.7)', () => {
    const abroad = (amount: bigint, fee: bigint, exchangeRate: string | null) =>
      settled({ type: 'adjustment', currency: 'aed', amount, fee, exchangeRate });
    const [taken, back] = [abroad(-9912n, 5509n, '3.6725'), abroad(9915n, -5510n, '3.6735')];
    const answer = abroad(0n, 5509n, null);
    // At the rate at which the money was taken, wherever Stripe lists it.
    for (const all of [
      [taken, answer, back],
      [answer, back, taken],
    ]) {
      const fees = disputeFeesCents(dispute(2699n, all));
      expect(all.map((one, i) => [one, fees[i]])).toEqual(
        all.map((one) => [one, one === back ? -1500n : 1500n]),
      );
      expect(takenCents(dispute(2699n, all))).toBe(0n);
    }
    expect(takenCents(dispute(2699n, [taken, answer]))).toBe(2699n);
    expect(
      disputeFeesCents(dispute(2699n, [moved(-2699n), settled({ amount: 0n, fee: 1500n })])),
    ).toEqual([159n, 1500n]);
    expect(() => disputeFeesCents(dispute(2699n, [answer]))).toThrow('no exchange rate');
  });
});

describe('whether anything of a payment is left with us (plan 5.5, P4)', () => {
  const left = (refundedCents: bigint, taken: bigint, totalCents = 2699n) =>
    !allOfPayment({ totalCents, refundedCents, takenCents: taken });

  it('counts refunds to the cent', () => {
    expect(left(0n, 0n)).toBe(true);
    expect(left(2698n, 0n)).toBe(true);
    expect(left(2699n, 0n)).toBe(false);
  });

  it('takes a dispute for all of it whose bank reckons at another rate, up or down', () => {
    expect(left(0n, 2699n)).toBe(false);
    expect(left(0n, 2676n)).toBe(false);
    expect(left(0n, 2731n)).toBe(false);
    // From four fifths on: 2159.2 cents.
    expect(left(0n, 2160n)).toBe(false);
    expect(left(0n, 2159n)).toBe(true);
    expect(left(0n, 1000n)).toBe(true);
  });

  it('and of what refunds have left, not of the payment', () => {
    expect(left(1000n, 1690n)).toBe(false);
    expect(left(1000n, 1359n)).toBe(true);
    expect(left(1000n, 1360n)).toBe(false);
    // The bank takes the whole of a payment of which a part had gone back.
    expect(left(1000n, 2699n)).toBe(false);
  });
});
