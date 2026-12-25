import { describe, expect, it } from 'vitest';

import { balanceSubject } from './stripe-balance';

describe('what a movement at Stripe is about (plan 5.7)', () => {
  it.each([
    ['charge', 'charge', 'payment'],
    ['payment', 'charge', 'payment'],
    ['refund', 'refund', 'refund'],
    ['payment_refund', 'refund', 'refund'],
    ['refund_failure', 'refund_failure', 'refund'],
    ['adjustment', 'dispute', 'dispute'],
    ['adjustment', 'dispute_reversal', 'dispute'],
    // Stripe puts something right by hand: that has no row here, and somebody has to know why.
    ['adjustment', 'other_adjustment', 'unknown'],
    ['payout', 'payout', 'account'],
    ['payout_failure', 'payout_reversal', 'account'],
    ['stripe_fee', 'fee', 'account'],
    ['tax_fee', 'tax', 'account'],
    ['topup', 'topup', 'account'],
    ['transfer', 'transfer', 'unknown'],
    // A word that Stripe adds one day, or one that every object has.
    ['time_travel', 'time_travel', 'unknown'],
    ['constructor', 'constructor', 'unknown'],
  ])('%s, reported as %s: %s', (type, reportingCategory, subject) => {
    expect(balanceSubject({ type, reportingCategory })).toBe(subject);
  });
});
