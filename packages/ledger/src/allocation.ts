import { BPS_DENOMINATOR, bpsOf, rhu } from './rounding';

/**
 * Sale allocation and the launch boost (plan 5.2 and 5.3). Pure functions: amounts in, ledger
 * lines out, no I/O. The worker posts what these return, with idempotency keys
 * `alloc:<order_id>` and `boost:<order_id>`.
 */

/** The attribution decided for a paid order (plan 6.2). */
export type Attribution = 'credited' | 'self_purchase' | 'fraud' | 'no_code' | 'free_copy';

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
  | { kind: 'flag'; reason: 'non_positive_n' };

/**
 * Throws a RangeError for rates that could allocate more than N or break the plan's order of shares.
 * @sp/config checks the terms with this same rule, so the two cannot drift.
 */
export function checkSplitRates(rates: SplitRates): void {
  for (const [name, value] of Object.entries(rates)) {
    if (value < 0n || value > BPS_DENOMINATOR) {
      throw new RangeError(`${name} must be between 0 and 10000, got ${value}`);
    }
  }
  if (rates.boost_creator_bps < rates.creator_bps) {
    throw new RangeError('boost_creator_bps must not be below creator_bps');
  }
  // Two shares that are each rounded half-up can take one cent more than their exact sum. So
  // the largest streamer share plus the third share must stay below 100% when both are posted;
  // exactly 100% is safe only when the third share is zero.
  const third = rates.referral_bps > rates.platform_bps ? rates.referral_bps : rates.platform_bps;
  const total = rates.boost_creator_bps + third;
  if (total > BPS_DENOMINATOR || (total === BPS_DENOMINATOR && third > 0n)) {
    throw new RangeError('rates could allocate more than N');
  }
}

/**
 * Splits N for one paid order (plan 5.2 steps 5-9), in the plan's order:
 * - step 5: N of zero or less posts nothing and flags the order;
 * - credited: streamer S = rhu(N x creator_bps); when referred, the referrer gets
 *   R = rhu(N x referral_bps) and the platform line is 0, otherwise platform = rhu(N x platform_bps);
 * - self_purchase, no_code and free_copy: no streamer or referrer line, platform share only
 *   (free review copies normally have no order at all, plan 6.2);
 * - the publisher takes the remainder, so the lines always sum to N.
 * One level is guaranteed here: a referral line exists only for the order's own streamer.
 */
export function allocate(input: AllocationInput): AllocationResult {
  checkSplitRates(input.rates);
  const { n, rates } = input;
  if (n <= 0n) return { kind: 'flag', reason: 'non_positive_n' };

  const credited = input.attribution === 'credited';
  const referred = credited && input.referred;

  const creator = credited ? bpsOf(n, rates.creator_bps) : 0n;
  const referrer = referred ? bpsOf(n, rates.referral_bps) : 0n;
  const platform = referred ? 0n : bpsOf(n, rates.platform_bps);
  const publisher = n - creator - referrer - platform;
  if (publisher < 0n) {
    // Unreachable with rates that pass checkSplitRates; kept so a future change cannot post it.
    throw new RangeError(`Allocation would leave the publisher at ${publisher} cents`);
  }

  const lines: AllocationLine[] = [];
  if (credited) lines.push({ account: 'creator', line: 'commission', amount: creator });
  if (referred) {
    lines.push({ account: 'referrer', line: 'referral', amount: referrer, source: 'commission' });
  }
  lines.push({ account: 'platform', line: 'platform_share', amount: platform });
  lines.push({ account: 'publisher', line: 'publisher_share', amount: publisher });

  return { kind: 'post', lines };
}

/**
 * The launch-boost top-up for a credited sale at clearing (plan 5.3): the streamer's total for
 * the sale becomes rhu(N x boost_creator_bps) exactly, and the publisher gives up the same
 * amount, so the group sums to 0. Computed as a difference, not as "add 20%", because two
 * separately rounded shares can miss the half-up 50% by a cent.
 *
 * Takes the sale's posted lines, so only a credited sale (one with this sale's commission
 * line) can be boosted, and the publisher can never end up below zero for the order.
 */
export function boostTopUp(
  n: bigint,
  saleLines: readonly AllocationLine[],
  rates: SplitRates,
): AllocationLine[] {
  checkSplitRates(rates);
  if (n <= 0n) throw new RangeError('A boost needs a sale with a positive N');
  if (sumLines(saleLines) !== n) throw new RangeError('The sale lines do not sum to N');

  const commission = saleLines.filter((l) => l.account === 'creator' && l.line === 'commission');
  if (commission.length !== 1) {
    throw new RangeError('Only a credited sale, with one commission line, can be boosted');
  }
  const streamerLine = commission[0]?.amount ?? 0n;
  if (streamerLine !== bpsOf(n, rates.creator_bps)) {
    throw new RangeError("The commission line is not this sale's streamer share");
  }

  const topUp = rhu(n * rates.boost_creator_bps, BPS_DENOMINATOR) - streamerLine;
  const publisher = saleLines
    .filter((l) => l.account === 'publisher')
    .reduce((total, l) => total + l.amount, 0n);
  if (publisher - topUp < 0n) {
    throw new RangeError(`The boost would leave the publisher at ${publisher - topUp} cents`);
  }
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
