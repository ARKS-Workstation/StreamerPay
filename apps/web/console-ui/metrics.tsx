'use client';

import { DataTable, type Column } from '@sp/ui/components';
import Link from 'next/link';

import type {
  CohortRow,
  CohortView,
  EngagementRow,
  EngagementView,
  InvitedRow,
  MetricTile,
  PaceRow,
  PostingRow,
  PostingView,
} from '../lib/metrics';
import styles from './console.module.css';
import metrics from './metrics.module.css';

/** A rate, or that its window is not over yet. */
const rateOf = (value: string | null) => value ?? <span className={metrics.open}>open</span>;

function Tiles({ label, tiles }: { label: string; tiles: readonly MetricTile[] }) {
  if (tiles.length === 0) return null;
  return (
    <ul className={metrics.tiles} aria-label={label}>
      {tiles.map((tile) => (
        <li key={tile.label} className={metrics.tile}>
          <span className="t-label">{tile.label}</span>
          <span className="t-mono-lg">{rateOf(tile.value)}</span>
          <span className={`t-body-sm ${styles.muted}`} data-when="">
            {tile.over}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** Metric 1 (plan 11.8): who engaged after their first email, by the week it went out. */
export function LeadEngagement({ windows, tiles, rows }: EngagementView) {
  const columns: readonly Column<EngagementRow>[] = [
    {
      key: 'week',
      header: 'Week of',
      when: true,
      render: (row) => <span data-when="">{row.week}</span>,
    },
    { key: 'leads', header: 'Leads', numeric: true, render: (row) => row.leads },
    {
      key: 'engaged',
      header: `In ${windows.full}`,
      numeric: true,
      render: (row) => row.engaged,
    },
    { key: 'rate', header: 'Rate', numeric: true, render: (row) => rateOf(row.rate) },
    { key: 'fast', header: `In ${windows.fast}`, numeric: true, render: (row) => row.fast },
    { key: 'fastRate', header: 'Fast rate', numeric: true, render: (row) => rateOf(row.fastRate) },
  ];
  return (
    <section className={styles.section} aria-labelledby="engagement">
      <h2 className="t-h3" id="engagement">
        Lead engagement
      </h2>
      <p className={`t-body ${styles.muted}`}>
        Leads who replied or signed in after their first email (E1), by the week it went out. An
        email that bounced is not counted.
      </p>
      <Tiles label="Lead engagement in short" tiles={tiles} />
      <DataTable
        label="Lead engagement by week"
        columns={columns}
        rows={rows}
        rowId={(row) => row.id}
        compact
        empty={{
          title: 'No first emails yet.',
          body: 'Each week in which E1 goes out gets a row here.',
        }}
      />
    </section>
  );
}

/** A month, in the first column of a table of months. */
const monthColumn = <Row extends { month: string }>(header: string): Column<Row> => ({
  ...{ key: 'month', header, when: true },
  render: (row) => <span data-when="">{row.month}</span>,
});

/** The months of one of metrics 2 to 4 under its tile: how many streamers, and how many made it. */
export function Cohorts({
  label,
  view: { tiles, rows },
  month,
  made,
  empty,
}: {
  label: string;
  view: CohortView;
  /** What happened in the month to those who are counted in it. */
  month: string;
  /** What they had to do, as the header of its column. */
  made: string;
  empty: { title: string; body: string };
}) {
  const columns: readonly Column<CohortRow>[] = [
    monthColumn(month),
    { key: 'streamers', header: 'Streamers', numeric: true, render: (row) => row.streamers },
    { key: 'made', header: made, numeric: true, render: (row) => row.made },
    { key: 'rate', header: 'Rate', numeric: true, render: (row) => rateOf(row.rate) },
  ];
  return (
    <>
      <Tiles label={`${label} in short`} tiles={tiles} />
      <DataTable
        label={`${label} by month`}
        columns={columns}
        rows={rows}
        rowId={(row) => row.id}
        compact
        empty={empty}
      />
    </>
  );
}

/** Metric 2 (plan 11.8): who became active in time. */
export function Activation({ days, view }: { days: number; view: CohortView }) {
  return (
    <section className={styles.section} aria-labelledby="activation">
      <h2 className="t-h3" id="activation">
        Activation
      </h2>
      <p className={`t-body ${styles.muted}`}>
        Streamers who played one of our games on their channel and had somebody come through their
        link, within {days} days. The days begin with their code, or with the first build that was
        out.
      </p>
      <Cohorts
        label="Activation"
        view={view}
        month="Days began in"
        made={`Active in ${days} days`}
        empty={{
          title: 'Nobody could play yet.',
          body: 'The count starts with the first build that is published.',
        }}
      />
      <p className="t-body-sm">
        <Link href="/console/metrics/activation" className="sp-tap">
          How long activation takes
        </Link>
      </p>
    </section>
  );
}

/** Metric 3 (plan 11.8), before the launch and after it, which are not one rate. */
export function FirstConversion({
  days,
  before,
  after,
}: {
  days: number;
  before: CohortView;
  after: CohortView;
}) {
  const month = 'Became active in';
  return (
    <section className={styles.section} aria-labelledby="conversion">
      <h2 className="t-h3" id="conversion">
        First conversion
      </h2>
      <p className={`t-body ${styles.muted}`}>
        Active streamers whose viewers took the next step within {days} days of the activation.
      </p>
      <h3 className={`t-h4 ${metrics.part}`}>Before the launch</h3>
      <p className={`t-body-sm ${styles.muted}`}>
        A viewer of theirs confirmed that they want to hear when a game is out.
      </p>
      <Cohorts
        label="Conversion before the launch"
        view={before}
        month={month}
        made="With a sign-up"
        empty={{
          title: 'Nobody became active before the launch.',
          body: 'Streamers who do are counted by the sign-ups that their viewers confirm.',
        }}
      />
      <h3 className={`t-h4 ${metrics.part}`}>After the launch</h3>
      <p className={`t-body-sm ${styles.muted}`}>
        A credited sale of theirs that was not refunded.
      </p>
      <Cohorts
        label="Conversion after the launch"
        view={after}
        month={month}
        made="With a sale"
        empty={{
          title: 'No game is on sale yet.',
          body: 'Streamers who become active from then on are counted by their sales.',
        }}
      />
    </section>
  );
}

/** Metric 4 (plan 11.8): who sold again. */
export function RepeatSellers({
  days,
  gap,
  view,
}: {
  days: number;
  gap: number;
  view: CohortView;
}) {
  return (
    <section className={styles.section} aria-labelledby="repeat">
      <h2 className="t-h3" id="repeat">
        Repeat sellers
      </h2>
      <p className={`t-body ${styles.muted}`}>
        Streamers who sold again within {days} days of their first sale, with a stream or a video at
        least {gap} days after the first that sold.
      </p>
      <Cohorts
        label="Repeat sellers"
        view={view}
        month="First sale in"
        made="Sold again"
        empty={{ title: 'No sales yet.', body: 'The first sale of a streamer starts their days.' }}
      />
    </section>
  );
}

/** How long it took streamers to become active: the view behind metric 2. */
export function ActivationPace({
  tiles,
  rows,
}: {
  tiles: readonly MetricTile[];
  rows: readonly PaceRow[];
}) {
  const columns: readonly Column<PaceRow>[] = [
    monthColumn('Days began in'),
    { key: 'streamers', header: 'Streamers', numeric: true, render: (row) => row.streamers },
    { key: 'active', header: 'Active by now', numeric: true, render: (row) => row.active },
    { key: 'median', header: 'Median days', numeric: true, render: (row) => row.median },
  ];
  return (
    <>
      <Tiles label="Days to activation in short" tiles={tiles} />
      <DataTable
        label="Days to activation by month"
        columns={columns}
        rows={rows}
        rowId={(row) => row.id}
        compact
        empty={{
          title: 'Nobody could play yet.',
          body: 'The count starts with the first build that is published.',
        }}
      />
    </>
  );
}

/** What came of the invite links. */
export function Invites({
  tiles,
  rows,
}: {
  tiles: readonly MetricTile[];
  rows: readonly InvitedRow[];
}) {
  const columns: readonly Column<InvitedRow>[] = [
    monthColumn('Signed up in'),
    { key: 'joined', header: 'Streamers', numeric: true, render: (row) => row.joined },
    { key: 'invited', header: 'Invited', numeric: true, render: (row) => row.invited },
    { key: 'active', header: 'Of these, active', numeric: true, render: (row) => row.active },
    { key: 'sold', header: 'With a sale', numeric: true, render: (row) => row.sold },
  ];
  return (
    <>
      <Tiles label="Invites in short" tiles={tiles} />
      <DataTable
        label="Invited streamers by month"
        columns={columns}
        rows={rows}
        rowId={(row) => row.id}
        compact
        empty={{
          title: 'Nobody signed up yet.',
          body: 'Each month with a sign-up gets a row here.',
        }}
      />
    </>
  );
}

/** Metric 5 (plan 11.8): how many streamers posted each month, and what they sold. */
export function PostingStreamers({ tiles, sold, rows }: PostingView) {
  const columns: readonly Column<PostingRow>[] = [
    {
      key: 'month',
      header: 'Month',
      when: true,
      render: (row) => (
        <span data-when="">
          {row.month}
          {row.open ? <span className={metrics.open}> so far</span> : null}
        </span>
      ),
    },
    {
      key: 'streamers',
      header: 'Posting streamers',
      numeric: true,
      render: (row) => row.streamers,
    },
    ...(sold
      ? ([
          { key: 'sales', header: 'Credited sales', numeric: true, render: (row) => row.sales },
          {
            key: 'each',
            header: 'Sales per streamer',
            numeric: true,
            render: (row) => rateOf(row.salesEach),
          },
        ] satisfies Column<PostingRow>[])
      : []),
  ];
  return (
    <section className={styles.section} aria-labelledby="posting">
      <h2 className="t-h3" id="posting">
        Posting streamers
      </h2>
      <p className={`t-body ${styles.muted}`}>
        Streamers with at least one stream or video of our games in the month.
      </p>
      <Tiles label="Posting streamers in short" tiles={tiles} />
      <DataTable
        label="Posting streamers by month"
        columns={columns}
        rows={rows}
        rowId={(row) => row.id}
        compact
        empty={{
          title: 'Nothing posted yet.',
          body: 'The first stream or video of one of our games starts the count.',
        }}
      />
    </section>
  );
}
