import type postgres from 'postgres';

import { simplifiedAddress } from './accounts';

/**
 * Whether two orders are one buyer's (P30), as an SQL condition over two rows of `orders` by their
 * aliases. True or false, never null, so `NOT` works. `sameBuyer` in @sp/domain is the same rule.
 */
export function sameBuyer(
  sql: postgres.Sql | postgres.TransactionSql,
  a: string,
  b: string,
): postgres.PendingQuery<postgres.Row[]> {
  const [one, other] = [sql(a), sql(b)];
  return sql`(
    ${one}.buyer_user_id = ${other}.buyer_user_id
    OR coalesce(${one}.card_fingerprint = ${other}.card_fingerprint, false)
    OR coalesce(${one}.device_id = ${other}.device_id, false)
    OR EXISTS (
      SELECT FROM users AS one_buyer JOIN users AS other_buyer
        ON ${simplifiedAddress(sql, 'other_buyer')} = ${simplifiedAddress(sql, 'one_buyer')}
      WHERE one_buyer.id = ${one}.buyer_user_id AND other_buyer.id = ${other}.buyer_user_id
    )
  )`;
}
