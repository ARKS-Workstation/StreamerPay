import { REPEAT_SELLER } from '@sp/config';
import type postgres from 'postgres';

import { isShare } from './balances';
import { isDoubtful } from './videos';

/**
 * Puts down who has sold again (plan 11.7 S7, P32; `creator.repeat_seller`): a stream or a video at
 * least a week after the first that sold, and a credited sale within a week of it. It reads what the
 * detector and the ledger have put down, whichever came first: a video can be found a day after it
 * sold. A sale that was taken back by then does not count, and what is put down stays. Says how many
 * there are more.
 */
export async function recordRepeatSellers(
  sql: postgres.Sql | postgres.TransactionSql,
  now: Date,
): Promise<number> {
  const days = (count: number) => sql`make_interval(hours => ${24 * count})`;
  const recorded = await sql`
    WITH seller AS (
      SELECT f.subject_id AS id FROM funnel_events f
      WHERE f.event = 'creator.first_sale' AND NOT EXISTS (
        SELECT FROM funnel_events again
        WHERE again.subject_id = f.subject_id AND again.event = 'creator.repeat_seller'
      )
    ), sale AS (
      SELECT e.account_id AS creator_id, o.paid_at
      FROM seller JOIN ledger_entries e ON e.account_type = 'creator' AND e.account_id = seller.id
      JOIN orders o ON o.id = e.order_id
      WHERE NOT ${isShare(sql, 'e')}
      GROUP BY e.account_id, o.id HAVING sum(e.amount_cents) > 0
    ), posted AS (
      SELECT creator_id, started_at AS at FROM streams JOIN seller ON seller.id = creator_id
      UNION ALL
      SELECT creator_id, published_at FROM videos JOIN seller ON seller.id = creator_id
      WHERE published_at <= ${now} AND NOT ${isDoubtful(sql)}
    ), sold AS (
      SELECT posted.creator_id, posted.at, min(sale.paid_at) AS paid_at
      FROM posted JOIN sale ON sale.creator_id = posted.creator_id
        AND sale.paid_at >= posted.at AND sale.paid_at < posted.at + ${days(REPEAT_SELLER.saleDays)}
      GROUP BY posted.creator_id, posted.at
    ), first AS (
      SELECT creator_id, min(at) AS at FROM sold GROUP BY creator_id
    )
    INSERT INTO funnel_events (subject_id, event, occurred_at, source)
    SELECT sold.creator_id, 'creator.repeat_seller', min(sold.paid_at), 'repeat_check'
    FROM sold JOIN first ON first.creator_id = sold.creator_id
    WHERE sold.at >= first.at + ${days(REPEAT_SELLER.gapDays)}
    GROUP BY sold.creator_id
    ON CONFLICT DO NOTHING
  `;
  return recorded.count;
}
