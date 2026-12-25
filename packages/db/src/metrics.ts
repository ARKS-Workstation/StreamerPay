import { METRICS, terms } from '@sp/config';
import type postgres from 'postgres';

/**
 * The funnel's metrics (plan 11.8, P32), counted from what has happened each time they are asked
 * for: nothing here is kept. A week begins on Monday and a month on its first day, both in UTC.
 */

/** Metric 1 for the leads whose first email went out in one week. */
export interface EngagementWeek {
  /** Its Monday. */
  from: Date;
  /** When the last of these emails went. */
  lastSent: Date;
  /** Leads whose first email was delivered: sent, and it did not bounce. */
  leads: number;
  /** Of these, the ones who replied or signed in within `terms.fast_signal_hours` (T34). */
  fast: number;
  /** The same within `METRICS.engagementDays`. */
  engaged: number;
}

/** The weeks from `since` on in which first emails went out, the latest first. */
export async function engagementByWeek(sql: postgres.Sql, since: Date): Promise<EngagementWeek[]> {
  const rows = await sql<EngagementWeek[]>`
    SELECT date_trunc('week', e1.sent_at, 'UTC') AS "from", max(e1.sent_at) AS "lastSent",
           count(*)::int AS leads,
           count(*) FILTER (
             WHERE first.at < e1.sent_at + make_interval(hours => ${terms.fast_signal_hours})
           )::int AS fast,
           count(*) FILTER (
             WHERE first.at < e1.sent_at + make_interval(hours => ${24 * METRICS.engagementDays})
           )::int AS engaged
    FROM messages e1 CROSS JOIN LATERAL (
      SELECT min(f.occurred_at) AS at FROM funnel_events f
      WHERE f.subject_id = e1.lead_id AND f.event = 'lead.engaged' AND f.occurred_at >= e1.sent_at
    ) first
    WHERE e1.sequence_step = 1 AND e1.sent_at >= ${since} AND NOT EXISTS (
      SELECT FROM email_harm h WHERE h.provider_id = e1.provider_id AND h.reason = 'bounce'
    )
    GROUP BY 1 ORDER BY 1 DESC
  `;
  return [...rows];
}

/** Metric 5 for one month. */
export interface PostingMonth {
  /** Its first day. */
  from: Date;
  /** Streamers of ours with at least one stream or video of our games. */
  streamers: number;
  /** Credited sales paid in it that still stand: not refunded, and not lost in a dispute. */
  sales: number;
}

/**
 * The months from `since` on in which somebody posted or a credited sale was made, the latest
 * first. A streamer counts from the month they joined: a video they had made before says nothing
 * of us. A video is kept for as long as it is public (10.2), so a month that is over can still lose
 * a few.
 */
export async function postingByMonth(sql: postgres.Sql, since: Date): Promise<PostingMonth[]> {
  const rows = await sql<PostingMonth[]>`
    WITH counted AS (
      SELECT date_trunc('month', at, 'UTC') AS month, count(DISTINCT creator_id)::int AS streamers,
             0 AS sales
      FROM (
        SELECT creator_id, started_at AS at FROM streams
        UNION ALL
        SELECT creator_id, published_at FROM videos
      ) posted JOIN creators c ON c.id = posted.creator_id
      WHERE at >= ${since} AND at >= date_trunc('month', c.created_at, 'UTC') GROUP BY 1
      UNION ALL
      SELECT date_trunc('month', paid_at, 'UTC'), 0, count(*)::int FROM orders
      WHERE paid_at >= ${since} AND attribution = 'credited'
        AND status NOT IN ('refunded', 'dispute_lost')
      GROUP BY 1
    )
    SELECT month AS "from", sum(streamers)::int AS streamers, sum(sales)::int AS sales
    FROM counted GROUP BY 1 ORDER BY 1 DESC
  `;
  return [...rows];
}
