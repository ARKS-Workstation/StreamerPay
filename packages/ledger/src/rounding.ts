/**
 * Money arithmetic for the ledger. Every amount is a whole number of US cents held as a bigint;
 * nothing that touches money uses floating point (CLAUDE.md, plan section 4 conventions).
 */

/** Basis points in one whole: 10,000 bps = 100%. */
export const BPS_DENOMINATOR = 10_000n;

/**
 * `rhu(a, b)`: a divided by b, rounded half-up to a whole cent (plan 5.2).
 * Defined for a >= 0 and b > 0. Reversals round on their size first and are then
 * made negative (plan 5.5), so a negative numerator is a programming error.
 */
export function rhu(a: bigint, b: bigint): bigint {
  if (b <= 0n) throw new RangeError(`rhu: divisor must be positive, got ${b}`);
  if (a < 0n) throw new RangeError(`rhu: numerator must not be negative, got ${a}`);
  return (2n * a + b) / (2n * b);
}

/** A share of `amount` in basis points, rounded half-up: rhu(amount x bps, 10,000). */
export function bpsOf(amount: bigint, bps: bigint): bigint {
  if (bps < 0n || bps > BPS_DENOMINATOR) {
    throw new RangeError(`bpsOf: basis points must be between 0 and 10000, got ${bps}`);
  }
  return rhu(amount * bps, BPS_DENOMINATOR);
}
