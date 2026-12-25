import { rhu } from './rounding';

/**
 * Money between two currencies (plan 5.2 step 4). When the Stripe account settles in another
 * currency than the buyer paid in, Stripe states its fee in that currency, with the rate it used:
 * paid amount x rate = settled amount, both in their currency's smallest unit. The way back is a
 * division, done on whole numbers: a rate is a decimal text here, never a floating-point number.
 */

/** Digits before the point, digits after it, and the exponent JavaScript writes for small rates. */
const DECIMAL = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d{1,2}))?$/i;

/** A decimal text such as `3.6725` or `6.6e-5` as a fraction of two whole numbers. */
export function decimalRatio(text: string): { numerator: bigint; denominator: bigint } {
  const parts = DECIMAL.exec(text);
  if (!parts) throw new RangeError(`not a decimal number: ${JSON.stringify(text)}`);
  const [, whole = '', decimals = '', exponent = '0'] = parts;
  const power = Number(exponent) - decimals.length;
  const digits = BigInt(whole + decimals);
  return power >= 0
    ? { numerator: digits * 10n ** BigInt(power), denominator: 1n }
    : { numerator: digits, denominator: 10n ** BigInt(-power) };
}

/**
 * What a settled amount was in the currency that was paid, rounded half-up to its smallest unit:
 * settled / rate.
 */
export function beforeExchange(settled: bigint, rate: string): bigint {
  const { numerator, denominator } = decimalRatio(rate);
  if (numerator === 0n) throw new RangeError('an exchange rate must be above zero');
  return rhu(settled * denominator, numerator);
}
