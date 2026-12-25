import { openQueueItem, type QueueEvidence } from '@sp/db';

import { withAdmin } from './db';

/**
 * The checks of the money, as they left things on a fixed day (plan 5.7): no worker runs beside the
 * pages here, so nothing else changes what they say.
 */

const ORDER = '01958f2e-6c00-7000-8000-00000000000c';
const at = (time: string) => new Date(`2025-03-${time}Z`);

/** What waits, the newest last: two checks that failed, and what only one side has. */
const WRONG: readonly (
  | { kind: 'invariant'; subject: string; day: string; evidence: QueueEvidence['invariant'] }
  | {
      kind: 'reconciliation';
      subject: string;
      day: string;
      evidence: QueueEvidence['reconciliation'];
    }
)[] = [
  {
    ...{ kind: 'reconciliation', subject: 'stripe:txn_picture', day: '03T05:18:00' },
    evidence: {
      ...{ side: 'stripe', summary: 'A payment at Stripe belongs to no order.' },
      facts: [
        { label: 'Stripe’s number', value: { code: 'txn_picture' } },
        { label: 'Amount', value: { cents: 2999 } },
      ],
    },
  },
  {
    ...{ kind: 'invariant', subject: `invariant:taken_twice:${ORDER}`, day: '04T05:43:00' },
    evidence: {
      summary: 'More of a payment went back than was paid',
      facts: [
        { label: 'Order', value: { code: ORDER } },
        { label: 'Paid', value: { cents: 2699 } },
        { label: 'Refunded', value: { cents: 2699 } },
        { label: 'Taken by the bank', value: { cents: 2699 } },
      ],
    },
  },
  {
    ...{ kind: 'reconciliation', subject: `order:${ORDER}`, day: '05T05:18:00' },
    evidence: {
      ...{ side: 'platform', summary: 'The payment of an order is not on our balance at Stripe.' },
      facts: [{ label: 'Order', value: { code: ORDER } }],
    },
  },
];

/** Has the checks run on 5 March 2025, and find something wrong or nothing. */
export async function checkedMoney(found: 'wrong' | 'well'): Promise<void> {
  await uncheckMoney();
  await withAdmin(async (sql) => {
    await sql`
      INSERT INTO ledger_check_runs (run, began_at, finished_at, orders, faults) VALUES
        ('all', ${at('05T05:43:00')}, ${at('05T05:44:00')}, 12480, ${found === 'wrong' ? 1 : 0}),
        ('changed', ${at('05T09:22:00')}, ${at('05T09:22:01')}, 31, 0)
    `;
    await sql`
      INSERT INTO stripe_balance_reads (read_to, finished_at)
      VALUES (${at('05T05:17:00')}, ${at('05T05:18:00')})
    `;
    if (found === 'well') return;
    for (const { kind, subject, day, evidence } of WRONG) {
      const item = { subject, now: at(day) };
      if (kind === 'invariant') await openQueueItem(sql, { kind, evidence, ...item });
      else await openQueueItem(sql, { kind, evidence, ...item });
    }
  });
}

/** Takes all of it away again, with whatever other checks left in the queue. */
export const uncheckMoney = (): Promise<void> =>
  withAdmin(async (sql) => {
    await sql`DELETE FROM founder_queue_items WHERE status = 'open'`;
    await sql`DELETE FROM ledger_check_runs`;
    await sql`DELETE FROM stripe_balance_reads`;
  });
