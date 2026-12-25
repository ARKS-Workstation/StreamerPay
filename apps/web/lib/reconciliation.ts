import {
  ledgerRows,
  ledgerTotals,
  QUEUE_KINDS,
  queueItemTitle,
  writeAudit,
  type FounderQueueKind,
  type LastCheckRun,
  type QueueItem,
} from '@sp/db';
import {
  postingsHeading,
  postingsLine,
  startOfDay,
  totalsHeading,
  totalsLine,
  type DayRange,
} from '@sp/domain';
import type postgres from 'postgres';

import { consoleFounder, webConsoleDeps, type ConsoleDeps } from './console';
import { goTo, readFormBody } from './http';
import { requestLogger } from './log';
import { CONSOLE_SIGN_IN } from './paths';

/**
 * Whether Stripe, our orders and the ledger agree (plan 5.7, 14.2): what waits for a founder because they
 * do not, when they were last compared, and the ledger as a file for the accountant.
 */

export const RECONCILIATION_PATH = '/console/reconciliation';
/** Where the form of the accountant's file goes. */
export const EXPORT_PATH = '/console/api/reconciliation/export';

/** What this page lists of the queue: what one side has and the other has not, and failed checks. */
export const RECONCILED: readonly FounderQueueKind[] = ['reconciliation', 'invariant'];

/** One thing that does not add up. */
export interface UnmatchedRow {
  id: string;
  href: string;
  what: string;
  kind: string;
  since: string;
}

export const unmatchedRow = (item: QueueItem, moment: (at: Date) => string): UnmatchedRow => ({
  id: item.id,
  href: `/console/queue/${item.id}`,
  what: queueItemTitle(item),
  kind: QUEUE_KINDS[item.kind].label,
  since: moment(item.openedAt),
});

/** When something was last compared, as a tile. */
export interface LastLook {
  label: string;
  value: string;
  note: string;
}

const orders = (count: number) =>
  count === 1 ? '1 order' : `${count.toLocaleString('en-US')} orders`;

export function lastLooks(
  { readTo, runs }: { readTo: Date | null; runs: readonly LastCheckRun[] },
  moment: (at: Date) => string,
): LastLook[] {
  const looked = (run: LastCheckRun['run'], when: string) => {
    const last = runs.find((one) => one.run === run);
    return {
      value: last ? moment(last.finishedAt) : 'Not yet',
      note: last ? `${when}. ${orders(last.orders)} the last time.` : `${when}.`,
    };
  };
  return [
    { label: 'Everything checked', ...looked('all', 'Every night') },
    { label: 'Changes checked', ...looked('changed', 'Every hour') },
    {
      label: 'Stripe’s balance read',
      value: readTo ? moment(readTo) : 'Not yet',
      note: 'Once a day, before the nightly check.',
    },
  ];
}

/** The two files: a line for each publisher, or one for everything that happened. */
const FILES = ['totals', 'postings'] as const;
type LedgerFile = (typeof FILES)[number];

/** Ten years: more days than this are a slip of the hand. */
const MOST_DAYS = 3_660;

/** What is wrong with the days that a founder chose; the page says it in words. */
export type RangeProblem = 'days' | 'order' | 'long';

/** The days of a form, if they are some. */
export function readRange(from: string, to: string): DayRange | RangeProblem {
  const [first, last] = [startOfDay(from), startOfDay(to)];
  if (!first || !last) return 'days';
  if (last < first) return 'order';
  return (last.getTime() - first.getTime()) / 86_400_000 >= MOST_DAYS ? 'long' : { from, to };
}

async function* postingsFile(sql: postgres.Sql, range: DayRange): AsyncGenerator<string> {
  yield postingsHeading();
  for await (const day of ledgerRows(sql, range)) {
    if (day.length > 0) yield day.map(postingsLine).join('');
  }
}

/** Text as it is made, one piece at a time, as fast as whoever downloads it takes it. */
function streamed(
  pieces: AsyncGenerator<string>,
  failed: (error: unknown) => void,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await pieces.next();
        if (done) controller.close();
        else controller.enqueue(encoder.encode(value));
      } catch (error) {
        failed(error);
        // The download breaks off: a file that lacks its end must not look like a whole one.
        controller.error(error);
      }
    },
    async cancel() {
      await pieces.return(undefined);
    },
  });
}

/** The routes of the reconciliation page, for `app/console/api/reconciliation`. */
export function reconciliationRoutes(getDeps: () => ConsoleDeps = webConsoleDeps) {
  return {
    /**
     * POST a form with `from` and `to`, days in UTC, and `file`: the ledger of those days as a CSV file
     * (plan 5.7). A plain form leads here, so that the browser writes the file as it comes: whoever is
     * not signed in any more, or has chosen no range, is sent to the page that says so. It is a post, so
     * that no link of somebody else's puts a line in the audit log.
     */
    export: async (request: Request): Promise<Response> => {
      const deps = getDeps();
      const form = await readFormBody(request, 1024);
      if (!form.ok) return form.response;
      const who = await consoleFounder(request, deps);
      if (who instanceof Response) return goTo(CONSOLE_SIGN_IN);
      const field = (name: string) => form.value.get(name) ?? '';
      const range = readRange(field('from'), field('to'));
      if (typeof range === 'string') return goTo(`${RECONCILIATION_PATH}?range=${range}#export`);
      const file: LedgerFile = FILES.find((one) => one === field('file')) ?? 'totals';

      const { sql, clock = () => new Date() } = deps;
      const { from, to } = range;
      await writeAudit(
        sql,
        {
          actor: `founder:${who.founder.userId}`,
          action: 'ledger.export',
          entity: `ledger_export:${from}_${to}`,
          after: { file, from, to },
        },
        clock(),
      );
      const log = requestLogger(request.headers);
      const body =
        file === 'totals'
          ? totalsHeading() +
            (await ledgerTotals(sql, range)).map((total) => totalsLine(range, total)).join('')
          : streamed(postingsFile(sql, range), (error) =>
              log.error({ event: 'ledger.export_failed', err: error }, 'the export broke off'),
            );
      return new Response(body, {
        headers: {
          'Cache-Control': 'no-store',
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="streamerpay-${file}-${from}-to-${to}.csv"`,
          'X-Content-Type-Options': 'nosniff',
        },
      });
    },
  };
}
