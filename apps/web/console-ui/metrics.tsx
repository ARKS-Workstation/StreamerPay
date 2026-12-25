'use client';

import { DataTable, type Column } from '@sp/ui/components';

import type {
  EngagementRow,
  EngagementView,
  MetricTile,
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
