import type postgres from 'postgres';

/**
 * Dollars and cents as a text, "29.99", for the files that people take their data along in: those have
 * no slots to fill, and a number would lose its zeros.
 */
export type Dollars = string;

/** Cents of the database as such a text. */
export const dollars = (sql: postgres.Sql | postgres.TransactionSql, cents: postgres.Fragment) =>
  sql`to_char(${cents}::numeric / 100, 'FM999999999999990.00')`;

/** Cents as such a text. */
export function inDollars(cents: bigint): Dollars {
  const size = cents < 0n ? -cents : cents;
  return `${cents < 0n ? '-' : ''}${size / 100n}.${String(size % 100n).padStart(2, '0')}`;
}
