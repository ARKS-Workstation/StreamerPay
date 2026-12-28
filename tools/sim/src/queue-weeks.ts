import { REPLY_CHECKS_A_WEEK } from '@sp/config';
import { QUEUE_KINDS, type FounderQueueKind } from '@sp/db';
import type postgres from 'postgres';

import { QUEUE_ITEMS_A_WEEK } from './rates';

/** How many items came, and when. */
export interface Came {
  /** Opened in each week of the month. */
  byWeek: number[];
  /** And in the weeks after it. */
  after: number;
  total: number;
  /** For a week of a month like this one, what came after the month included: it came from it. */
  aWeek: number;
}

/** The founder queue of a month, by kind and week: what LG.3 is about (P36). */
export interface QueueWeeks {
  weeks: number;
  kinds: (Came & {
    kind: FounderQueueKind;
    label: string;
    /** How many of them the queue's own rule decided, since no founder had by its deadline. */
    byRule: number;
  })[];
  all: Came;
  /** Without what the rule decided, which waits for nobody (P36 parts 1 and 3). The limit is for these. */
  forFounder: Came;
  fits: boolean;
}

interface Row {
  kind: FounderQueueKind;
  week: number;
  ruled: boolean;
  items: number;
}

export async function queueWeeks(
  sql: postgres.Sql,
  { from, days }: { from: Date; days: number },
): Promise<QueueWeeks> {
  const weeks = Math.ceil(days / 7);
  const rows = await sql<Row[]>`
    SELECT kind, floor(extract(epoch FROM created_at - ${from}::timestamptz) / (7 * 86400))::int AS week,
      status = 'defaulted' AS ruled, count(*)::int AS items
    FROM founder_queue_items GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
  `;
  const came = (some: readonly Row[]): Came => {
    const count = (is: (row: Row) => boolean) =>
      some.filter(is).reduce((sum, { items }) => sum + items, 0);
    const total = count(() => true);
    const checks = count(({ kind }) => kind === 'reply_check');
    return {
      byWeek: Array.from({ length: weeks }, (_, week) => count((row) => row.week === week)),
      after: count(({ week }) => week >= weeks),
      total,
      // A month has four weeks and two days: what it brings is spread over that. Replies to check come
      // by the calendar week, of which a month touches six, and never more than so many in one.
      aWeek: ((total - checks) * 7) / days + Math.min((checks * 7) / days, REPLY_CHECKS_A_WEEK),
    };
  };
  const forFounder = came(rows.filter(({ ruled }) => !ruled));
  return {
    weeks,
    kinds: (Object.keys(QUEUE_KINDS) as FounderQueueKind[]).map((kind) => {
      const own = rows.filter((row) => row.kind === kind);
      const byRule = came(own.filter(({ ruled }) => ruled)).total;
      return { kind, label: QUEUE_KINDS[kind].label, byRule, ...came(own) };
    }),
    all: came(rows),
    forFounder,
    fits: forFounder.aWeek <= QUEUE_ITEMS_A_WEEK,
  };
}
