import { CSV_MARK, csvCell, csvLine } from './csv';

/**
 * The ledger as a file for the accountant (plan 5.7): what buyers paid and got back, and who earned
 * what of it, in US dollars. Either every posting of some days, or what they come to for each publisher
 * and for all of them together. Nothing in it says who a buyer or a streamer is.
 */

/** The columns with money, in the order of the file, and the heading of each. */
export const LEDGER_AMOUNTS = [
  // What buyers were charged, and what of that is sales tax and the card fee (5.2).
  ['charged', 'Gross charged'],
  ['tax', 'Sales tax'],
  ['cardFees', 'Card fees'],
  // Below zero for money that left us, above for money that came back.
  ['refunds', 'Refunds'],
  ['disputes', 'Disputes'],
  // The ledger's lines, by whose account they are on; what was taken back is below zero.
  ['commission', 'Streamer commission'],
  ['boosts', 'Launch boosts'],
  ['referrals', 'Referral shares'],
  ['publisher', 'Publisher share'],
  ['platform', 'Platform share'],
  ['costs', 'Company costs'],
] as const;

export type LedgerAmount = (typeof LEDGER_AMOUNTS)[number][0];
/** Whole cents. */
export type LedgerAmounts = Readonly<Record<LedgerAmount, bigint>>;

/** What a publisher's games came to over some days, or all games together. */
export interface LedgerTotal {
  publisher: string;
  amounts: LedgerAmounts;
}

/** One thing that happened to the money of an order, or a cost of ours. */
export interface LedgerRow {
  at: Date;
  what: string;
  /** Null for a cost that belongs to no order. */
  publisher: string | null;
  game: string | null;
  orderId: string | null;
  /** The posting's own key, or Stripe's number for a payment, a refund or a dispute. */
  reference: string | null;
  amounts: LedgerAmounts;
}

/** Days, as '2027-01-31', both of them included. */
export interface DayRange {
  from: string;
  to: string;
}

/** "-1234.05": exact, and a number to a spreadsheet. */
export const decimalDollars = (cents: bigint): string => {
  const size = cents < 0n ? -cents : cents;
  return `${cents < 0n ? '-' : ''}${size / 100n}.${String(size % 100n).padStart(2, '0')}`;
};

const HEADINGS = LEDGER_AMOUNTS.map(([, heading]) => `${heading} (USD)`);
const cellsOf = (amounts: LedgerAmounts) =>
  // Digits, a point and a sign of our own: nothing that a sheet could run.
  LEDGER_AMOUNTS.map(([amount]) => decimalDollars(amounts[amount]));

/** The heading of the file with a line for each publisher. */
export const totalsHeading = (): string =>
  CSV_MARK + csvLine(['From', 'To', 'Publisher', ...HEADINGS]);

export const totalsLine = ({ from, to }: DayRange, { publisher, amounts }: LedgerTotal): string =>
  csvLine([from, to, csvCell(publisher), ...cellsOf(amounts)]);

/** The heading of the file with a line for everything that happened. */
export const postingsHeading = (): string =>
  CSV_MARK +
  csvLine(['Time (UTC)', 'What', 'Publisher', 'Game', 'Order', 'Reference', ...HEADINGS]);

export const postingsLine = (row: LedgerRow): string =>
  csvLine([
    // As a spreadsheet reads a time, whatever its country.
    row.at.toISOString().slice(0, 19).replace('T', ' '),
    ...[row.what, row.publisher, row.game, row.orderId, row.reference].map((text) =>
      csvCell(text ?? ''),
    ),
    ...cellsOf(row.amounts),
  ]);

const DAY_MS = 86_400_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The moment a day in UTC begins; null for what is no day. */
export function startOfDay(day: string): Date | null {
  const at = new Date(`${day}T00:00:00Z`);
  // 30 February is read as a day of March.
  return DAY.test(day) && !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === day
    ? at
    : null;
}

export const dayOf = (at: Date): string => at.toISOString().slice(0, 10);

/** The day after. */
export const nextDay = (day: Date): Date => new Date(day.getTime() + DAY_MS);

/** The first and last day of the month before the one of `now`: what is most often filed. */
export function lastMonth(now: Date): DayRange {
  const [year, month] = [now.getUTCFullYear(), now.getUTCMonth()];
  return {
    from: dayOf(new Date(Date.UTC(year, month - 1, 1))),
    to: dayOf(new Date(Date.UTC(year, month, 0))),
  };
}
