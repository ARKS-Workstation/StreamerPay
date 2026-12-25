/**
 * What a checkout's address says (design 7.2, 9.3): what went wrong on the way to the payment, and
 * what the buyer has answered already, so that nobody is asked the same thing twice (design 11).
 */

/** `?problem=declined`. */
export const PROBLEM_PARAM = 'problem';
/** For how many seconds to wait, with the problem `limit`. */
export const WAIT_PARAM = 'wait';
/** Where they said they live. */
export const LIVES_PARAM = 'lives';
/** They are back from Stripe's page. */
export const BACK_PARAM = 'back';

/** Where a buyer lives, as far as the law's right to withdraw depends on it (plan 6.1 step 4). */
export const LIVES = ['eu_uk', 'elsewhere'] as const;
export type Lives = (typeof LIVES)[number];

export const PROBLEMS = [
  'lives',
  'consent',
  'limit',
  'changed',
  'paused',
  'unavailable',
  'again',
  'declined',
  'expired',
] as const;
export type CheckoutProblem = (typeof PROBLEMS)[number];

/** An answer that is missing: that is said where it is given. */
export type MissingAnswer = 'lives' | 'consent';
export const isMissing = (problem: CheckoutProblem): problem is MissingAnswer =>
  problem === 'lives' || problem === 'consent';

/** What happened, that no money moved, and what to do. */
export const NOTICE: Record<Exclude<CheckoutProblem, MissingAnswer | 'limit'>, string> = {
  changed:
    'Your order has changed since you opened this page. Nothing was charged. Check it, then go on.',
  paused: 'Sales are paused for a moment. Nothing was charged. Try again soon.',
  unavailable: 'We couldn’t open the payment page. Nothing was charged. Try again in a minute.',
  again:
    'You went on to pay in another tab too. Nothing was charged. Finish there, or go on from here.',
  declined: 'Your payment didn’t go through. Nothing was charged. Try another card.',
  expired: 'Checkout timed out. Nothing was charged. Start again.',
};
