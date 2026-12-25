import { METRICS, terms } from '@sp/config';
import type {
  ActivationPace,
  Cohort,
  EngagementWeek,
  InvitedMonth,
  PostingMonth,
  ReferralFigures,
} from '@sp/db';
import { formatDate, formatMoney, type DateContext } from '@sp/ui/format';

/**
 * What the console says of the funnel's metrics (plan 11.8, design 7.2): a tile for each number,
 * over a row for each week or month. One whose window is not over has no rate yet: it is `null`
 * here, and "open" on the page.
 */

/** A metric in one number. */
export interface MetricTile {
  label: string;
  value: string | null;
  /** What it is counted over. */
  over: string;
}

export interface EngagementRow {
  id: string;
  week: string;
  leads: number;
  fast: number;
  fastRate: string | null;
  engaged: number;
  rate: string | null;
}

export interface EngagementView {
  /** The two windows, as the page writes them. */
  windows: { fast: string; full: string };
  tiles: MetricTile[];
  rows: EngagementRow[];
}

export interface PostingRow {
  id: string;
  month: string;
  /** The month is not over. */
  open: boolean;
  streamers: number;
  sales: number;
  salesEach: string | null;
}

export interface PostingView {
  tiles: MetricTile[];
  /** Whether a credited sale has been made: without one, the page says nothing of sales. */
  sold: boolean;
  rows: PostingRow[];
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The Monday `back` weeks before the one of `now`'s week, in UTC. */
export const weekStart = (now: Date, back = 0): Date =>
  new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() - ((now.getUTCDay() + 6) % 7) - 7 * back,
    ),
  );

/** The first day of the month `back` months before `now`'s, in UTC. */
export const monthStart = (now: Date, back = 0): Date =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));

const percent = (count: number, of: number) => `${((count / of) * 100).toFixed(1)}%`;

const dayOf = (at: Date) => at.toISOString().slice(0, 10);

/** The first day of the month after the one that begins at `from`, in UTC. */
const nextMonth = (from: Date): Date => monthStart(from, -1);

/** "February", and "December 2026" for a month of another year. */
const monthName = (from: Date, now: Date, { locale }: Pick<DateContext, 'locale'>): string =>
  new Intl.DateTimeFormat(locale, {
    month: 'long',
    ...(from.getUTCFullYear() === now.getUTCFullYear() ? {} : { year: 'numeric' }),
    timeZone: 'UTC',
  }).format(from);

export interface CohortRow {
  id: string;
  month: string;
  /** Streamers whose days began in it, and those of them who made it so far. */
  streamers: number;
  made: number;
  rate: string | null;
}

export interface CohortView {
  tiles: MetricTile[];
  rows: CohortRow[];
}

/**
 * Metrics 2, 3 and 4: the streamers of each month, and how many of them took the next step within
 * their days. The tile counts everybody whose days are over, so it is not a month behind.
 */
export function cohortView(
  months: readonly Cohort[],
  { label, over }: { label: string; over: string },
  now: Date,
  dates: DateContext,
): CohortView {
  if (months.length === 0) return { tiles: [], rows: [] };
  /** When a month's rate is final: somebody else may join until it is over. */
  const closes = ({ from, closes: last }: Cohort) => Math.max(+nextMonth(from), +last);
  const closed = months.reduce((sum, month) => sum + month.closed, 0);
  const made = months.reduce((sum, month) => sum + month.closedMade, 0);
  const first = new Date(Math.min(...months.map(closes)));
  return {
    tiles: [
      closed > 0
        ? { label, value: percent(made, closed), over: `${over}: ${made} of ${closed} streamers` }
        : {
            label,
            value: null,
            over: `${over}: the first month closes ${formatDate(first, dates)}`,
          },
    ],
    rows: months.map((month) => ({
      id: dayOf(month.from).slice(0, 7),
      month: monthName(month.from, now, dates),
      streamers: month.streamers,
      made: month.made,
      rate: now.getTime() < closes(month) ? null : percent(month.made, month.streamers),
    })),
  };
}

export interface PaceRow {
  id: string;
  month: string;
  streamers: number;
  active: number;
  /** Half took fewer days, and half more. */
  median: string;
}

/** How long it took streamers to become active (11.8, the view behind metric 2). */
export function paceView(
  { all, months }: { all: ActivationPace; months: readonly ActivationPace[] },
  now: Date,
  dates: DateContext,
): { tiles: MetricTile[]; rows: PaceRow[] } {
  const days = ({ medianDays }: ActivationPace) => medianDays?.toFixed(1) ?? '—';
  return {
    tiles:
      all.active === 0
        ? []
        : [
            {
              label: 'Median days to activation',
              value: days(all),
              over: `of the ${all.active} who are active, of ${all.streamers} streamers`,
            },
          ],
    rows: months.flatMap((month) =>
      month.from
        ? {
            id: dayOf(month.from).slice(0, 7),
            month: monthName(month.from, now, dates),
            streamers: month.streamers,
            active: month.active,
            median: days(month),
          }
        : [],
    ),
  };
}

export interface InvitedRow {
  id: string;
  month: string;
  joined: number;
  invited: number;
  active: number;
  sold: number;
}

/** The referral program in figures (11.8, plan 12). */
export function invitesView(
  figures: ReferralFigures,
  now: Date,
  dates: DateContext,
): { tiles: MetricTile[]; rows: InvitedRow[] } {
  const { months, inviters, withActive, sales, shareCents } = figures;
  const row = ({ from, ...counts }: InvitedMonth): InvitedRow => ({
    ...{ id: dayOf(from).slice(0, 7), month: monthName(from, now, dates) },
    ...counts,
  });
  return {
    tiles:
      inviters === 0
        ? []
        : [
            {
              label: 'Streamers who invited somebody',
              value: String(inviters),
              over: `${withActive} of them invited somebody who is active now`,
            },
            {
              label: 'Referral shares',
              value: formatMoney(shareCents),
              over: `from ${sales} ${sales === 1 ? 'sale' : 'sales'} of streamers who were invited, less what was taken back`,
            },
          ],
    rows: months.map(row),
  };
}

/** Metric 1: the leads of each week who engaged after their first email. */
export function engagementView(
  weeks: readonly EngagementWeek[],
  now: Date,
  dates: DateContext,
): EngagementView {
  /** When a week's rate is final: more first emails may go until it is over. */
  const closes = ({ from, lastSent }: EngagementWeek, windowMs: number) =>
    Math.max(from.getTime() + 7 * DAY, lastSent.getTime() + windowMs);
  const windows = {
    fast: `${terms.fast_signal_hours} hours`,
    full: `${METRICS.engagementDays} days`,
  };
  const ofWindow = {
    fast: { ms: terms.fast_signal_hours * HOUR, engaged: (week: EngagementWeek) => week.fast },
    full: { ms: METRICS.engagementDays * DAY, engaged: (week: EngagementWeek) => week.engaged },
  };
  const rate = (week: EngagementWeek, { ms, engaged }: (typeof ofWindow)['fast']) =>
    now.getTime() < closes(week, ms) ? null : percent(engaged(week), week.leads);

  const tile = (label: string, window: 'fast' | 'full'): MetricTile => {
    const { ms, engaged } = ofWindow[window];
    const closed = weeks.filter((week) => now.getTime() >= closes(week, ms));
    const leads = closed.reduce((sum, week) => sum + week.leads, 0);
    const count = closed.reduce((sum, week) => sum + engaged(week), 0);
    const over = `engaged within ${windows[window]} of E1`;
    if (leads > 0) {
      return { label, value: percent(count, leads), over: `${over}: ${count} of ${leads} leads` };
    }
    const first = new Date(Math.min(...weeks.map((week) => closes(week, ms))));
    return {
      label,
      value: null,
      over: `${over}: the first week closes ${formatDate(first, dates)}`,
    };
  };
  return {
    windows,
    tiles:
      weeks.length === 0 ? [] : [tile('Lead engagement', 'full'), tile('Fast signals', 'fast')],
    rows: weeks.map((week) => ({
      id: dayOf(week.from),
      week: formatDate(week.from, { ...dates, now, timeZone: 'UTC' }),
      leads: week.leads,
      fast: week.fast,
      fastRate: rate(week, ofWindow.fast),
      engaged: week.engaged,
      rate: rate(week, ofWindow.full),
    })),
  };
}

/** Metric 5: how many streamers posted each month, and once there are sales, the sales for each. */
export function postingView(
  months: readonly PostingMonth[],
  now: Date,
  dates: DateContext,
): PostingView {
  const oldest = months.at(-1);
  if (!oldest) return { tiles: [], sold: false, rows: [] };
  const found = new Map(months.map((month) => [month.from.getTime(), month]));
  const rows: PostingRow[] = [];
  // A month in which nobody posted is a result too.
  for (let back = 0; monthStart(now, back) >= oldest.from; back += 1) {
    const from = monthStart(now, back);
    const { streamers = 0, sales = 0 } = found.get(from.getTime()) ?? {};
    const open = back === 0;
    rows.push({
      id: dayOf(from).slice(0, 7),
      month: monthName(from, now, dates),
      open,
      streamers,
      sales,
      salesEach: open ? null : streamers === 0 ? '—' : (sales / streamers).toFixed(2),
    });
  }
  const sold = months.some((month) => month.sales > 0);
  // The last month that is over, or in the first month, the days so far.
  const latest = rows[1] ?? rows[0];
  if (!latest) return { tiles: [], sold, rows };
  const over = latest.open ? `in ${latest.month} so far` : `in ${latest.month}`;
  return {
    tiles: [
      { label: 'Posting streamers', value: String(latest.streamers), over },
      ...(sold
        ? [
            {
              label: 'Sales per posting streamer',
              value: latest.salesEach,
              over: `credited, ${over}: ${latest.sales} in all`,
            },
          ]
        : []),
    ],
    sold,
    rows,
  };
}
