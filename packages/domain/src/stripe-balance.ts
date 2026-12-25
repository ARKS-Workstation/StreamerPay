import type { BalanceTransactionFacts } from './payments';

/**
 * What a movement on our balance at Stripe is about (plan 5.7): a payment, a refund or a dispute,
 * which we have a row for, or the account itself, such as a payout to our bank or a fee of Stripe's
 * own. Of anything else Stripe does not say what it is about, so a founder looks at it.
 */
export const BALANCE_SUBJECTS = ['payment', 'refund', 'dispute', 'account', 'unknown'] as const;
export type BalanceSubject = (typeof BALANCE_SUBJECTS)[number];

/** By Stripe's `type`. A buyer pays by card only (P6), so what belongs to other ways is not here. */
const SUBJECT_OF: ReadonlyMap<string, BalanceSubject> = new Map([
  ['charge', 'payment'],
  ['payment', 'payment'],
  ['refund', 'refund'],
  ['payment_refund', 'refund'],
  ['refund_failure', 'refund'],
  ...(
    [
      ...['payout', 'payout_cancel', 'payout_failure', 'topup', 'topup_reversal'],
      ...['stripe_fee', 'stripe_fx_fee', 'tax_fee', 'network_cost'],
      ...['reserve_transaction', 'reserved_funds', 'reserve_hold', 'reserve_release'],
      ...['payment_network_reserve_hold', 'payment_network_reserve_release'],
      ...['payout_minimum_balance_hold', 'payout_minimum_balance_release'],
    ] as const
  ).map((type) => [type, 'account'] as const),
]);

export function balanceSubject({
  type,
  reportingCategory,
}: Pick<BalanceTransactionFacts, 'type' | 'reportingCategory'>): BalanceSubject {
  // An adjustment is money of a dispute, or something that Stripe has put right by hand.
  if (type === 'adjustment') return /^dispute/.test(reportingCategory) ? 'dispute' : 'unknown';
  return SUBJECT_OF.get(type) ?? 'unknown';
}
