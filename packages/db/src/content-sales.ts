import type postgres from 'postgres';

import { isShare } from './balances';
import { RECAP_DELAY_MINUTES } from './streams';

/**
 * Which of a streamer's streams or videos a sale of theirs came from (plan 9.3, 9.4, 9.10). A link
 * that carried the ID of one of them says so. Any other sale belongs to the stream that was on when
 * it was paid, or that had ended within the hour, which is when that stream's recap is made. So no
 * sale counts twice, and one that came between streams counts for none.
 *
 * `WITH ${contentSales(…)} SELECT … FROM content_sales`: a row for each sale that still stands, with
 * `order_id`, `content_id` (null when it belongs to none) and `amount_cents`, which is what the sale
 * brings them without the launch boost.
 */
export const contentSales = (
  sql: postgres.Sql | postgres.TransactionSql,
  creatorId: string,
): postgres.PendingQuery<postgres.Row[]> => sql`
  standing AS (
    SELECT e.order_id, max(e.amount_cents) FILTER (WHERE e.line = 'commission') AS amount_cents
    FROM ledger_entries e
    WHERE e.account_type = 'creator' AND e.account_id = ${creatorId} AND NOT ${isShare(sql, 'e')}
    GROUP BY e.order_id HAVING sum(e.amount_cents) > 0
  ),
  content_sales AS (
    SELECT standing.order_id, standing.amount_cents, coalesce(tagged.id, during.id) AS content_id
    FROM standing JOIN orders o ON o.id = standing.order_id
    LEFT JOIN LATERAL (
      SELECT platform_stream_id AS id FROM streams
      WHERE creator_id = ${creatorId} AND platform_stream_id = o.tracking_tag
      UNION ALL
      SELECT platform_video_id FROM videos
      WHERE creator_id = ${creatorId} AND platform_video_id = o.tracking_tag
      LIMIT 1
    ) AS tagged ON true
    LEFT JOIN LATERAL (
      SELECT platform_stream_id AS id FROM streams
      WHERE creator_id = ${creatorId} AND started_at <= o.paid_at
        AND (ended_at IS NULL
          OR o.paid_at < ended_at + make_interval(mins => ${RECAP_DELAY_MINUTES}))
      ORDER BY started_at DESC LIMIT 1
    ) AS during ON tagged.id IS NULL
  )
`;
