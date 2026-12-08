import { BPS_DENOMINATOR, bpsOf, rhu } from './rounding.js';

/**
 * Sale allocation and the launch boost (plan 5.2 and 5.3). Pure functions: amounts in, ledger
 * lines out, no I/O. The worker posts what these return, with idempotency keys
 * `alloc:<order_id>` and `boost:<order_id>`.
 */

/** The attribution decided for a paid order (plan 6.2). */
export type Attribution = 'credited' | 'self_purchase' | 'no_code' | 'free_copy';

/** Who a ledger line belongs to. */
export type LedgerAccount = 'creator' | 'referrer' | 'platform' | 'publisher';

/** What a line is (plan 12.5 for the referral line). */
export type LedgerLine = 'commission' | 'referral' | 'platform_share' | 'publisher_share' | 'boost';

export interface AllocationLine {
  account: LedgerAccount;
  line: LedgerLine;
  /** Signed amount in US cents. */
  amount: bigint;
  /** For the referral line: the line it is computed from, the recruit's commission (plan 5.2). */
  source?: LedgerLine;
}

/** Split rates, read from the order's terms snapshot (plan 6.3), in basis points. */
export interface SplitRates {
  creator_bps: bigint;
  platform_bps: bigint;
  referral_bps: bigint;
  boost_creator_bps: bigint;
}

export interface AllocationInput {
  /** N, the distributable amount in cents: amount charged - tax - card fee (plan 5.2 step 5). */
  n: bigint;
  attribution: Attribution;
  /** True when the credited streamer has a referrer whose referral is not voided. */
  referred: boolean;
  rates: SplitRates;
}

export type AllocationResult =
  /** Post these lines as one group; they sum to N. */
  | { kind: 'post'; lines: AllocationLine[] }
  /** N is zero or less: post nothing and flag the order for a founder (plan 5.2 step 5). */
  | { kind: 'flag'; reason: 'non_positive_n' }
  /** A free review copy: there is no sale to allocate (plan 6.2). */
  | { kind: 'none'; reason: 'free_copy' };

function checkRates(rates: SplitRates): void {
  for (const [name, value] of Object.entries(rates)) {
    if (value < 0n || value > BPS_DENOMINATOR) {
      throw new RangeError(`${name} must be between 0 and 10000, got ${value}`);
    }
  }
  if (rates.boost_creator_bps < rates.creator_bps) {
    throw new RangeError('boost_creator_bps must not be below creator_bps');
  }
  const third = rates.referral_bps > rates.platform_bps ? rates.referral_bps : rates.platform_bps;
  if (rates.boost_creator_bps + third > BPS_DENOMINATOR) {
    throw new RangeError('rates would allocate more than N');
  }
}

/**
 * Splits N for one paid order (plan 5.2 steps 6-9):
 * - credited: streamer S = rhu(N x creator_bps); referrer R = rhu(N x referral_bps) and no
 *   platform share when referred, otherwise platform = rhu(N x platform_bps);
 * - self_purchase and no_code: no streamer or referrer line, platform share only;
 * - the publisher takes the remainder, so the lines always sum to N.
 * One level is guaranteed here: a referral line exists only for the order's own streamer.
 */
export function allocate(input: AllocationInput): AllocationResult {
  if (input.attribution === 'free_copy') return { kind: 'none', reason: 'free_copy' };
  checkRates(input.rates);
  const { n, rates } = input;
  if (n <= 0n) return { kind: 'flag', reason: 'non_positive_n' };

  const credited = input.attribution === 'credited';
  const referred = credited && input.referred;

  const creator = credited ? bpsOf(n, rates.creator_bps) : 0n;
  const referrer = referred ? bpsOf(n, rates.referral_bps) : 0n;
  const platform = referred ? 0n : bpsOf(n, rates.platform_bps);
  const publisher = n - creator - referrer - platform;

  const lines: AllocationLine[] = [];
  if (credited) lines.push({ account: 'creator', line: 'commission', amount: creator });
  if (referred) {
    lines.push({ account: 'referrer', line: 'referral', amount: referrer, source: 'commission' });
  }
  if (!referred) lines.push({ account: 'platform', line: 'platform_share', amount: platform });
  lines.push({ account: 'publisher', line: 'publisher_share', amount: publisher });

  return { kind: 'post', lines };
}

/**
 * The launch-boost top-up for a credited sale at clearing (plan 5.3): the streamer's total for
 * the sale becomes rhu(N x boost_creator_bps) exactly, and the publisher gives up the same
 * amount, so the group sums to 0. Computed as a difference, not as "add 20%", because two
 * separately rounded shares can miss the half-up 50% by a cent.
 */
export function boostTopUp(n: bigint, commission: bigint, rates: SplitRates): AllocationLine[] {
  checkRates(rates);
  if (n <= 0n) throw new RangeError('A boost needs a sale with a positive N');
  if (commission !== bpsOf(n, rates.creator_bps)) {
    throw new RangeError("The commission passed in is not this sale's streamer line");
  }
  const topUp = rhu(n * rates.boost_creator_bps, BPS_DENOMINATOR) - commission;
  return [
    { account: 'creator', line: 'boost', amount: topUp },
    { account: 'publisher', line: 'publisher_share', amount: -topUp },
  ];
}

/** Price after the code discount (plan 5.2 step 2): P = L - rhu(L x code_discount_bps). */
export function discountedPrice(listPriceCents: bigint, codeDiscountBps: bigint): bigint {
  if (listPriceCents < 0n) throw new RangeError('A list price cannot be negative');
  return listPriceCents - bpsOf(listPriceCents, codeDiscountBps);
}

/** N = A - T - F (plan 5.2 step 5): amount charged, minus sales tax, minus the card fee. */
export function distributableAmount(charged: bigint, tax: bigint, fee: bigint): bigint {
  if (charged < 0n || tax < 0n || fee < 0n) {
    throw new RangeError('Charged amount, tax and fee cannot be negative');
  }
  return charged - tax - fee;
}

/** Sum of a group of lines. */
export function sumLines(lines: readonly AllocationLine[]): bigint {
  return lines.reduce((total, l) => total + l.amount, 0n);
}
