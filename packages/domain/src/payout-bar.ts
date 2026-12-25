import { terms } from '@sp/config';

/**
 * How far a streamer is from their next payout (plan 9.10, design 7.2 Payout bar): the one place
 * that the dashboard, the recap and the emails have it from. None of its words has an amount in it,
 * so they can stay while streamer-safe mode hides those (design 8.1).
 */
export interface PayoutProgress {
  /** What a payout takes: $25 the first time (T25), $50 after that (T26). */
  minimumCents: bigint;
  /**
   * What is there for it. Before the first payout that is what is reserved for it too. Below zero
   * after a refund of what was paid out.
   */
  clearedCents: bigint;
  /** What clears if nobody asks for a refund. */
  pendingCents: bigint;
  /** The game that sells most for them: how many sales, and what those brought. Null without any. */
  sells: { title: string; sales: number; cents: bigint } | null;
  /** Null once a payout reached them. */
  first: {
    /** Different buyers so far, as many as count. */
    buyers: number;
    /** A founder checked their sales by hand, so the number of buyers no longer matters (14.7). */
    byHand: boolean;
    /** When their oldest sale is old enough. Null when it is, and without a sale. */
    oldEnoughOn: Date | null;
  } | null;
  /** The day of the calendar on which the next batch is prepared (`nextPayoutDay`). */
  nextBatch: Date;
  /** The batch that pays them if nothing is refunded and no more is sold; null when none does. */
  batch: Date | null;
  /** All their payouts are on hold. */
  onHold: boolean;
  /**
   * Where a payout goes: nowhere yet, or no longer since their bank sent one back; to bank details
   * that nobody has confirmed yet, or whose name we check; or to theirs.
   */
  payTo: 'nowhere' | 'sent back' | 'being checked' | 'their bank';
}

export interface PayoutBar {
  /** What it says above the bar. */
  label: string;
  /** What it says beside the amounts, until a batch pays them. */
  facts: string[];
  /** Whole percents of what a payout takes: what cleared, and that with what is pending. */
  cleared: number;
  total: number;
}

/**
 * How many more sales a streamer needs: the larger of the sales that are missing to the amount, at
 * what one of theirs brings on average, and of the different buyers that are missing. It is
 * arithmetic on their own sales, and no forecast. Null when they have not sold anything themselves
 * to go by.
 */
export function salesToPayout({
  minimumCents,
  clearedCents,
  pendingCents,
  sells,
  first,
}: PayoutProgress): number | null {
  const missing = minimumCents - clearedCents - pendingCents;
  if (missing > 0n && !sells) return null;
  const forAmount =
    missing > 0n && sells ? (missing * BigInt(sells.sales) + sells.cents - 1n) / sells.cents : 0n;
  const buyers = first && !first.byHand ? terms.first_payout_min_buyers - first.buyers : 0;
  return Math.max(Number(forAmount), buyers, 0);
}

/** How whoever reads the bar writes a date. */
export interface BarDates {
  /** The day that a moment falls on where they are. */
  moment: (at: Date) => string;
  /** A day of the calendar, which is the same everywhere. */
  day: (day: Date) => string;
}

/** The bar in words and percents. */
export function payoutBar(progress: PayoutProgress, { moment, day }: BarDates): PayoutBar {
  const { minimumCents, clearedCents, pendingCents, sells, first, nextBatch, batch } = progress;
  // Rounded down: it is only full once the amount is there.
  const percent = (cents: bigint) => (cents > 0n ? Number((cents * 100n) / minimumCents) : 0);

  const facts: string[] = [];
  if (!batch && first && sells) {
    if (!first.byHand && first.buyers < terms.first_payout_min_buyers) {
      facts.push(`${first.buyers} of ${terms.first_payout_min_buyers} different buyers`);
    }
    if (first.oldEnoughOn) {
      facts.push(
        `oldest sale turns ${terms.first_payout_min_age_days} days on ${moment(first.oldEnoughOn)}`,
      );
    }
  }
  if (!batch && !first) facts.push(`next batch ${day(nextBatch)}`);

  return {
    label: labelOf(progress, day),
    facts,
    cleared: percent(clearedCents),
    total: percent(clearedCents + pendingCents),
  };
}

function labelOf(progress: PayoutProgress, day: BarDates['day']): string {
  const { clearedCents, pendingCents, sells, batch, onHold, payTo } = progress;
  if (onHold) return 'Your payouts are on hold';
  if (batch && payTo === 'their bank') return `You’re in the ${day(batch)} batch`;
  if (batch && (payTo === 'nowhere' || payTo === 'sent back')) {
    return `You’re set for the ${day(batch)} batch once we have your bank details`;
  }
  const needed = salesToPayout(progress);
  if (needed === 0) return 'You have enough for a payout';
  if (needed !== null && sells) {
    return `${needed} more ${sells.title} ${needed === 1 ? 'sale' : 'sales'} to your payout`;
  }
  // From here on they have sold nothing themselves: what there is comes from others' sales.
  return clearedCents + pendingCents > 0n
    ? 'On the way to your payout'
    : 'Your first sale starts this bar.';
}
