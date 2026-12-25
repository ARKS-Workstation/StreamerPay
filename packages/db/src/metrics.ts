import { METRICS, terms } from '@sp/config';
import type postgres from 'postgres';

import { isShare } from './balances';
import { referralCounts } from './referrals';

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

/** Streamers who came to a step in one month, and how many of them took the next one in time. */
export interface Cohort {
  /** The first day of the month. */
  from: Date;
  streamers: number;
  /** Those who took it within their window, so far. */
  made: number;
  /** Those whose window is over, and how many of these made it. */
  closed: number;
  closedMade: number;
  /** When the last window is over, if nobody else joins. */
  closes: Date;
}

type Fragment = postgres.PendingQuery<postgres.Row[]>;

/**
 * The months from `since` on in which somebody's window began, the latest first. `people` is a query
 * with a row for each streamer: `began`, and `made`, when they took the step, or null.
 */
async function cohorts(
  sql: postgres.Sql,
  { people, days, since, now }: { people: Fragment; days: number; since: Date; now: Date },
): Promise<Cohort[]> {
  const window = sql`make_interval(hours => ${24 * days})`;
  const rows = await sql<Cohort[]>`
    WITH people AS (${people}), judged AS (
      SELECT began, began + ${window} <= ${now} AS closed,
             coalesce(made < began + ${window}, false) AS in_time
      FROM people WHERE began >= ${since} AND began <= ${now}
    )
    SELECT date_trunc('month', began, 'UTC') AS "from", count(*)::int AS streamers,
           count(*) FILTER (WHERE in_time)::int AS made,
           count(*) FILTER (WHERE closed)::int AS closed,
           count(*) FILTER (WHERE closed AND in_time)::int AS "closedMade",
           max(began) + ${window} AS closes
    FROM judged GROUP BY 1 ORDER BY 1 DESC
  `;
  return [...rows];
}

/** When something first happened to each streamer, by its name in `funnel_events`. */
const firstTime = (sql: postgres.Sql, event: string): Fragment => sql`
  SELECT subject_id AS id, min(occurred_at) AS at FROM funnel_events
  WHERE event = ${event} GROUP BY subject_id
`;

/**
 * Every streamer with a code, from when they could have played a game of ours: `began` is when they
 * got the code, or when the first build came out if that was later, and `made` when they became
 * active. None while no build is out.
 */
const couldPlay = (sql: postgres.Sql): Fragment => sql`
  SELECT code.id, greatest(code.at, build.at) AS began, active.at AS made
  FROM (${firstTime(sql, 'creator.code_issued')}) AS code
  JOIN (SELECT min(published_at) AS at FROM releases) AS build ON build.at IS NOT NULL
  LEFT JOIN (${firstTime(sql, 'creator.activated')}) AS active ON active.id = code.id
`;

/** What the monthly metrics are asked for: the months from `since` on, as of `now`. */
export interface MetricSpan {
  since: Date;
  now: Date;
}

/** Metric 2: who became active in time, by the month in which they could first have played. */
export const activationByMonth = (sql: postgres.Sql, span: MetricSpan): Promise<Cohort[]> =>
  cohorts(sql, { ...span, people: couldPlay(sql), days: METRICS.activationDays });

/** Metric 3, counted apart for those who became active before there was a game to buy, and after. */
export interface ConversionByMonth {
  /** A viewer of theirs confirmed that they want to hear of a launch. */
  beforeLaunch: Cohort[];
  /** A credited sale that still stands: not refunded, and not lost in a dispute. */
  afterLaunch: Cohort[];
}

/**
 * Metric 3: whose viewers did something within two weeks of the activation, by its month. What they
 * did before counts as well, since the first of them may be why a streamer is active.
 */
export async function conversionByMonth(
  sql: postgres.Sql,
  span: MetricSpan,
): Promise<ConversionByMonth> {
  // When the first game went on sale. One that has left the store since did so too, before.
  const launched = sql`(
    SELECT min(notify_closed_at) AS at FROM games WHERE status IN ('on_sale', 'retired')
  )`;
  const active = firstTime(sql, 'creator.activated');
  const signUps = sql`
    SELECT own.creator_id AS id, min(s.confirmed_at) AS at
    FROM notify_signups s JOIN creator_codes own ON own.id = s.creator_code_id
    WHERE s.confirmed_at IS NOT NULL AND s.uncounted IS NULL GROUP BY 1
  `;
  const sales = sql`
    SELECT own.creator_id AS id, min(o.paid_at) AS at
    FROM orders o JOIN creator_codes own ON own.id = o.creator_code_id
    WHERE o.attribution = 'credited' AND o.paid_at IS NOT NULL
      AND o.status NOT IN ('refunded', 'dispute_lost')
    GROUP BY 1
  `;
  const people = (converted: Fragment, when: Fragment): Fragment => sql`
    SELECT active.at AS began, converted.at AS made
    FROM (${active}) AS active CROSS JOIN ${launched} AS launch
    LEFT JOIN (${converted}) AS converted ON converted.id = active.id
    WHERE ${when}
  `;
  const days = METRICS.conversionDays;
  const [beforeLaunch, afterLaunch] = await Promise.all([
    cohorts(sql, {
      ...{ ...span, days },
      people: people(signUps, sql`launch.at IS NULL OR active.at < launch.at`),
    }),
    cohorts(sql, { ...span, days, people: people(sales, sql`active.at >= launch.at`) }),
  ]);
  return { beforeLaunch, afterLaunch };
}

/** Metric 4: who sold again in time (`recordRepeatSellers`), by the month of their first sale. */
export const repeatByMonth = (sql: postgres.Sql, span: MetricSpan): Promise<Cohort[]> =>
  cohorts(sql, {
    ...{ ...span, days: METRICS.repeatDays },
    people: sql`
      SELECT first.at AS began, again.at AS made
      FROM (${firstTime(sql, 'creator.first_sale')}) AS first
      LEFT JOIN (${firstTime(sql, 'creator.repeat_seller')}) AS again ON again.id = first.id
    `,
  });

/** How long the streamers of one month took to become active; of all of them, for `from` null. */
export interface ActivationPace {
  from: Date | null;
  streamers: number;
  /** Those who have become active, whenever that was. */
  active: number;
  /** Half of these took fewer days, and half more. Null while there is none. */
  medianDays: number | null;
}

/** The pace of each month from `since` on, the latest first, and of all of them together. */
export async function activationPace(
  sql: postgres.Sql,
  { since, now }: MetricSpan,
): Promise<{ all: ActivationPace; months: ActivationPace[] }> {
  const rows = await sql<ActivationPace[]>`
    WITH people AS (${couldPlay(sql)})
    SELECT date_trunc('month', began, 'UTC') AS "from", count(*)::int AS streamers,
           count(made)::int AS active,
           -- Whoever was active before there was a build of ours took no time.
           percentile_cont(0.5) WITHIN GROUP (
             ORDER BY extract(epoch FROM greatest(made - began, interval '0')) / 86400
           ) FILTER (WHERE made IS NOT NULL) AS "medianDays"
    FROM people WHERE began >= ${since} AND began <= ${now}
    GROUP BY GROUPING SETS ((date_trunc('month', began, 'UTC')), ()) ORDER BY 1 DESC NULLS LAST
  `;
  const months = rows.filter(({ from }) => from !== null);
  const all = rows.find(({ from }) => from === null);
  return { all: all ?? { from: null, streamers: 0, active: 0, medianDays: null }, months };
}

/** What came of the invitations to the streamers who signed up in one month (plan 12). */
export interface InvitedMonth {
  from: Date;
  /** Everybody who got a code in it, and those of them who came through an invite link. */
  joined: number;
  invited: number;
  /** Of the invited ones, those who have become active, and those who have sold, by now. */
  active: number;
  sold: number;
}

/** The referral program in figures. */
export interface ReferralFigures {
  /** The latest month first. */
  months: InvitedMonth[];
  /** Streamers whose link somebody has come through, and those of them with a recruit who is active. */
  inviters: number;
  withActive: number;
  /** Sales that brought an inviter their share, and what they have of these. */
  sales: number;
  shareCents: bigint;
}

/** The figures of the referral program, by the month in which a streamer got their code (12, P32). */
export async function referralFigures(
  sql: postgres.Sql,
  { since, now }: MetricSpan,
): Promise<ReferralFigures> {
  const months = await sql<InvitedMonth[]>`
    SELECT date_trunc('month', code.at, 'UTC') AS "from", count(*)::int AS joined,
           count(*) FILTER (WHERE came.invited)::int AS invited,
           count(*) FILTER (WHERE came.invited AND active.at IS NOT NULL)::int AS active,
           count(*) FILTER (WHERE came.invited AND first.at IS NOT NULL)::int AS sold
    FROM (${firstTime(sql, 'creator.code_issued')}) AS code
    CROSS JOIN LATERAL (
      SELECT EXISTS (
        SELECT FROM referrals WHERE referred_creator_id = code.id AND ${referralCounts(sql)}
      ) AS invited
    ) AS came
    LEFT JOIN (${firstTime(sql, 'creator.activated')}) AS active ON active.id = code.id
    LEFT JOIN (${firstTime(sql, 'creator.first_sale')}) AS first ON first.id = code.id
    WHERE code.at >= ${since} AND code.at <= ${now}
    GROUP BY 1 ORDER BY 1 DESC
  `;
  const [all] = await sql<{ inviters: number; withActive: number; sales: number; cents: string }[]>`
    WITH pairs AS (
      SELECT referrer_creator_id AS inviter, creators.activated_at
      FROM referrals JOIN creators ON creators.id = referred_creator_id
      WHERE ${referralCounts(sql)}
    ), shares AS (
      SELECT sum(amount_cents) AS cents FROM ledger_entries e
      WHERE e.account_type = 'creator' AND ${isShare(sql, 'e')} GROUP BY e.order_id
    )
    SELECT (SELECT count(DISTINCT inviter) FROM pairs)::int AS inviters,
           (SELECT count(DISTINCT inviter) FROM pairs WHERE activated_at IS NOT NULL)::int
             AS "withActive",
           count(*) FILTER (WHERE cents > 0)::int AS sales, coalesce(sum(cents), 0)::text AS cents
    FROM shares
  `;
  return {
    months: [...months],
    ...{ inviters: all?.inviters ?? 0, withActive: all?.withActive ?? 0, sales: all?.sales ?? 0 },
    shareCents: BigInt(all?.cents ?? '0'),
  };
}
