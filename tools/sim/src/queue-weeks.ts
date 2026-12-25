import { QUEUE_KINDS, type FounderQueueKind } from '@sp/db';
import type postgres from 'postgres';

import { QUEUE_ITEMS_A_WEEK } from './rates';

/** The founder queue of a month, by kind and week: what LG.3 is about (P36). */
export interface QueueWeeks {
  weeks: number;
  kinds: {
    kind: FounderQueueKind;
    label: string;
    /** Items opened in each week, the weeks after the month in one. */
    byWeek: number[];
    after: number;
    /** How many came to a founder, and how many the queue's own rule decided. */
    byRule: number;
    total: number;
    /** For a week of a month like this one, what came after the month included: it came from it. */
    aWeek: number;
  }[];
  total: number;
  aWeek: number;
  /** The most that came in one week. */
  worst: number;
  fits: boolean;
}

export async function queueWeeks(
  sql: postgres.Sql,
  { from, days }: { from: Date; days: number },
): Promise<QueueWeeks> {
  const weeks = Math.ceil(days / 7);
  const rows = await sql<{ kind: FounderQueueKind; week: number; items: number; byRule: number }[]>`
    SELECT kind, floor(extract(epoch FROM created_at - ${from}::timestamptz) / (7 * 86400))::int AS week,
      count(*)::int AS items, count(*) FILTER (WHERE status = 'defaulted')::int AS "byRule"
    FROM founder_queue_items GROUP BY 1, 2 ORDER BY 1, 2
  `;
  // A month has four weeks and two days: what it brings is spread over that.
  const aWeek = (items: number) => (items * 7) / days;
  const kinds = (Object.keys(QUEUE_KINDS) as FounderQueueKind[]).map((kind) => {
    const own = rows.filter((row) => row.kind === kind);
    const all = (some: typeof own) => some.reduce((sum, { items }) => sum + items, 0);
    const total = all(own);
    return {
      ...{ kind, label: QUEUE_KINDS[kind].label, total, aWeek: aWeek(total) },
      byWeek: Array.from({ length: weeks }, (_, week) =>
        all(own.filter((one) => one.week === week)),
      ),
      after: all(own.filter(({ week }) => week >= weeks)),
      byRule: own.reduce((sum, row) => sum + row.byRule, 0),
    };
  });
  const total = kinds.reduce((sum, kind) => sum + kind.total, 0);
  const worst = Math.max(
    ...Array.from({ length: weeks }, (_, week) =>
      kinds.reduce((sum, { byWeek }) => sum + (byWeek[week] ?? 0), 0),
    ),
  );
  return {
    weeks,
    kinds,
    total,
    aWeek: aWeek(total),
    worst,
    fits: aWeek(total) <= QUEUE_ITEMS_A_WEEK,
  };
}
