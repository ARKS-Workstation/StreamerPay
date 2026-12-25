import { randomUUID } from 'node:crypto';

import { generateKeyEntry, parseKeyring } from '@sp/domain';
import type postgres from 'postgres';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { payOut, seedStreamer, type SeededOrder } from './fixtures';
import { clearQueueItem, decideQueueItem, getQueueItem, liveEvidence } from './founder-queue';
import { failingChecks, lastCheckRuns, runMoneyChecks, type CheckRun } from './money-check-runs';
import { findFaults } from './money-checks';
import { useSales } from './test-sales';

const sources = {
  sealing: parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS'),
};

describe('running the checks of the money (plan 5.7, 3.8)', () => {
  const sales = useSales();
  let founderId = '';

  const run = (kind: CheckRun, more: Partial<Parameters<typeof runMoneyChecks>[1]> = {}) =>
    runMoneyChecks(sales.app, { run: kind, clock: () => sales.now, ...more });
  /** Changes what no rule of the database lets anybody change. */
  const force = (change: (tx: postgres.TransactionSql) => Promise<unknown>) =>
    sales.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await change(tx);
    });
  /** Takes a cent from what the publisher has of an order, or gives it back. */
  const nudge = ({ orderId }: SeededOrder, cents = -1) =>
    force(
      (tx) => tx`
        UPDATE ledger_entries SET amount_cents = amount_cents + ${cents}
        WHERE order_id = ${orderId} AND line = 'publisher_share'
      `,
    );
  const items = (status = 'open') => sales.sql<
    { id: string; subject: string; evidence: Record<string, unknown> }[]
  >`
    SELECT id, subject, evidence FROM founder_queue_items
    WHERE kind = 'invariant' AND status = ${status} ORDER BY id
  `;
  const subjects = async (status?: string) =>
    (await items(status)).map(({ subject }) => subject).sort();
  /** Nothing has happened for two days. */
  const longAgo = () =>
    force(async (tx) => {
      await tx`UPDATE orders SET updated_at = now() - interval '2 days'`;
      await tx`UPDATE ledger_entry_groups SET created_at = now() - interval '2 days'`;
      await tx`UPDATE stripe_balance_transactions SET stored_at = now() - interval '2 days'`;
    });

  beforeAll(async () => {
    ({ userId: founderId } = await seedStreamer(sales.sql, 'ada_founds'));
    await sales.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
  });
  /** A shop where all is well, and where nothing was ever looked at. */
  beforeEach(async () => {
    await force(
      (tx) =>
        tx`TRUNCATE orders, payouts, ledger_check_runs, founder_queue_items, stripe_balance_transactions
          CASCADE`,
    );
    sales.now = new Date('2027-03-04T20:00:00Z');
  });

  it('brings what is wrong into the queue once, and closes the item when it is right again', async () => {
    const [good, bad] = [await sales.sale(), await sales.sale()];
    expect(await run('all')).toEqual({ orders: 2, faults: 0, opened: 0, cleared: 0, failed: [] });
    await nudge(bad);
    const wrong = [`invariant:posting_sum:${bad.orderId}`, `invariant:standing:${bad.orderId}`];
    expect(await run('all')).toMatchObject({ faults: 2, opened: 2, cleared: 0 });
    expect(await subjects()).toEqual(wrong);
    const [item] = await items();
    expect(item?.evidence).toEqual({
      summary: 'A posting for an order does not add up',
      facts: [
        { label: 'Order', value: { code: bad.orderId } },
        { label: 'Posting', value: { code: `alloc:${bad.orderId}` } },
        { label: 'Should come to', value: { cents: 2840 } },
        { label: 'Comes to', value: { cents: 2839 } },
      ],
    });
    expect(await failingChecks(sales.app)).toEqual([
      { check: 'posting_sum', count: 1, ids: [bad.orderId] },
      { check: 'standing', count: 1, ids: [bad.orderId] },
    ]);
    // Whoever looks again, at everything or at what has changed, finds it in the queue.
    for (const kind of ['all', 'changed'] as const) {
      expect(await run(kind)).toMatchObject({ faults: 2, opened: 0, cleared: 0 });
    }

    await nudge(bad, 1);
    sales.later(1);
    expect(await run('changed')).toMatchObject({ faults: 0, opened: 0, cleared: 2 });
    expect(await subjects()).toEqual([]);
    expect(await subjects('cleared')).toEqual(wrong);
    expect(await failingChecks(sales.app)).toEqual([]);
    const cleared = await getQueueItem(sales.app, item?.id ?? '');
    expect(cleared?.outcome).toMatchObject({ by: 'itself', founderEmail: null, at: sales.now });
    const [logged] = await sales.sql`
      SELECT actor, action, reason, at FROM audit_log
      WHERE entity = ${`founder_queue_item:${item?.id ?? ''}`}
    `;
    expect(logged).toEqual({
      ...{ actor: 'system:ledger-checks', action: 'founder_queue.clear', at: sales.now },
      reason: 'The check finds nothing wrong any more',
    });

    // If it happens again, it is a new item.
    await nudge(bad);
    expect(await run('all')).toMatchObject({ opened: 2 });
    expect(good.orderId).not.toBe(bad.orderId);
  });

  it('changes nothing in the ledger, whatever it finds', async () => {
    const order = await sales.sale();
    await nudge(order);
    const before = await sales.groups(order);
    await run('all');
    await run('changed');
    expect(await sales.groups(order)).toEqual(before);
  });

  it('looks every hour only at what has changed, and at what was wrong', async () => {
    const [old, wrong, settledLate] = [await sales.sale(), await sales.sale(), await sales.sale()];
    // Nothing was looked at before, so all of it is.
    expect(await run('changed')).toMatchObject({ orders: 3, faults: 0 });
    await nudge(wrong);
    await run('all');
    await longAgo();
    const looked: string[][] = [];
    const spy: typeof findFaults = (sql, name, scope) => {
      if (name === 'net') looked.push([...scope.ids]);
      return findFaults(sql, name, scope);
    };
    const looksAt = async () => {
      looked.length = 0;
      const { orders } = await run('changed', { find: spy });
      expect(looked.flat()).toHaveLength(orders);
      return looked.flat().sort();
    };
    expect(await looksAt()).toEqual([wrong.orderId]);

    // Something was posted for an order that is itself as it was.
    await force(
      (tx) => tx`
        UPDATE ledger_entry_groups SET created_at = now() WHERE order_id = ${settledLate.orderId}
      `,
    );
    expect(await looksAt()).toEqual([wrong.orderId, settledLate.orderId].sort());
    await longAgo();
    // Stripe says something new about its payment.
    await sales.app`
      INSERT INTO stripe_balance_transactions (id, type, reporting_category, subject, source_id, currency,
        amount, fee, net, cents, card_fee_cents, created_at)
      VALUES ('txn_new', 'charge', 'charge', 'payment', ${old.chargeId}, 'usd', 2999, 159, 2840, 2999,
        158, now())
    `;
    expect(await looksAt()).toEqual([wrong.orderId, old.orderId].sort());
    expect(await subjects()).toContain(`invariant:card_fee:${old.orderId}`);
    // And an order that somebody touched.
    await longAgo();
    await sales.sql`UPDATE orders SET sync_seq = 1 WHERE id = ${settledLate.orderId}`;
    expect(await looksAt()).toEqual([wrong.orderId, old.orderId, settledLate.orderId].sort());
  });

  it('goes on from the last run that came to its end, less an hour', async () => {
    const order = await sales.sale();
    await run('all');
    const [first] = await lastCheckRuns(sales.app);
    expect(first).toEqual({ run: 'all', finishedAt: expect.any(Date), orders: 1, faults: 0 });
    await force(async (tx) => {
      await tx`UPDATE ledger_entry_groups SET created_at = now() - interval '1 day'`;
      await tx`UPDATE orders SET updated_at = now() - interval '50 minutes'`;
    });
    expect(await run('changed')).toMatchObject({ orders: 1 });
    await force((tx) => tx`UPDATE orders SET updated_at = now() - interval '70 minutes'`);
    expect(await run('changed')).toMatchObject({ orders: 0 });
    // Runs before it that found something did come to their end.
    await nudge(order);
    expect(await run('all')).toMatchObject({ faults: 2 });
    expect(await run('changed')).toMatchObject({ orders: 1, faults: 2 });
    expect(await lastCheckRuns(sales.app)).toMatchObject([
      { run: 'all', orders: 1, faults: 2 },
      { run: 'changed', orders: 1, faults: 2 },
    ]);
  });

  it('is not a run when a check breaks, and the others are made all the same', async () => {
    const order = await sales.sale();
    await run('all');
    await nudge(order);
    await run('all');
    const broken: typeof findFaults = (sql, name, scope) =>
      name === 'standing'
        ? Promise.reject(new Error('no such column'))
        : findFaults(sql, name, scope);
    await nudge(order, 1);
    await longAgo();
    const before = await lastCheckRuns(sales.app);
    const result = await run('changed', { find: broken });
    expect(result).toMatchObject({
      ...{ cleared: 1, faults: 0 },
      failed: [{ check: 'standing', error: new Error('no such column') }],
    });
    // What the broken check had found before stays: nobody knows whether it is right again.
    expect(await subjects()).toEqual([`invariant:standing:${order.orderId}`]);
    expect(await lastCheckRuns(sales.app)).toEqual(before);
    expect(await run('changed')).toMatchObject({ cleared: 1, failed: [] });
  });

  it('stops when the worker has to, and looks at the same again', async () => {
    await sales.sale();
    await expect(run('all', { signal: AbortSignal.abort() })).rejects.toThrow(/abort/i);
    expect(await lastCheckRuns(sales.app)).toEqual([]);
  });

  it('reads everything in lots', async () => {
    const orders: SeededOrder[] = [];
    for (let i = 0; i < 5; i += 1) orders.push(await sales.sale());
    const lots: number[] = [];
    const find = vi.fn<typeof findFaults>((sql, name, scope) => {
      if (name === 'net') lots.push(scope.ids.length);
      return findFaults(sql, name, scope);
    });
    for (const order of orders) await nudge(order);
    expect(await run('all', { lot: 2, find })).toMatchObject({ orders: 5, faults: 10 });
    expect(lots).toEqual([2, 2, 1]);
    expect((await subjects()).filter((one) => one.includes('standing'))).toEqual(
      orders.map(({ orderId }) => `invariant:standing:${orderId}`).sort(),
    );
    lots.length = 0;
    expect(await run('changed', { lot: 3, find })).toMatchObject({ orders: 5, faults: 10 });
    expect(lots).toEqual([3, 2]);
    // Exactly full lots, too.
    lots.length = 0;
    expect(await run('all', { lot: 5, find })).toMatchObject({ orders: 5 });
    expect(lots).toEqual([5]);
  });

  it('brings no more than fifty of a kind at once', async () => {
    const order = await sales.sale();
    const many: typeof findFaults = async (_sql, name) =>
      name === 'net'
        ? Array.from({ length: 60 }, () => ({ id: randomUUID(), facts: [] }))
        : name === 'price'
          ? [{ id: order.orderId, facts: [] }]
          : [];
    expect(await run('all', { find: many })).toMatchObject({ faults: 61, opened: 51 });
    expect(await failingChecks(sales.app, 2)).toMatchObject([
      { check: 'price', count: 1 },
      { check: 'net', count: 50, ids: [expect.any(String), expect.any(String)] },
    ]);
    // As after a restore that went wrong: all of it is counted, and an item that waits still counts.
    const [last] = (await failingChecks(sales.app, 50)).filter(({ check }) => check === 'net');
    const wrong = Array.from({ length: 1200 }, () => ({ id: randomUUID(), facts: [] }));
    const flood: typeof findFaults = async (_sql, name) =>
      name === 'net' ? [...wrong, { id: last?.ids.at(-1) ?? '', facts: [] }] : [];
    expect(await run('all', { find: flood })).toMatchObject({
      ...{ faults: 1201, opened: 50, cleared: 50 },
    });
    expect(await failingChecks(sales.app, 2)).toMatchObject([{ check: 'net', count: 51 }]);
  });

  it('two at once open one item, and one of them closes it', async () => {
    const order = await sales.sale();
    await nudge(order);
    const twice = () => Promise.all([run('all'), run('all'), run('changed')]);
    expect((await twice()).reduce((sum, { opened }) => sum + opened, 0)).toBe(2);
    expect(await subjects()).toHaveLength(2);
    await nudge(order, 1);
    expect((await twice()).reduce((sum, { cleared }) => sum + cleared, 0)).toBe(2);
    expect(await subjects()).toEqual([]);
  });

  describe('a founder', () => {
    const decide = async (subject: string, decision: string) => {
      const item = (await items()).find((one) => one.subject === subject);
      return decideQueueItem(sales.app, item?.id ?? '', {
        ...{ founderId, decision, reason: 'The bank keeps it.', now: sales.now },
      });
    };

    it('who leaves something as it is hears of it no more, unless the amounts change', async () => {
      const order = await sales.sale();
      await sales.refundAll(order);
      // A bank takes the money of a payment that we have refunded, and nobody gets it back.
      await sales.dispute(order, { status: 'lost' });
      await sales.settle(order);
      const subject = `invariant:taken_twice:${order.orderId}`;
      expect(await run('all')).toMatchObject({ faults: 1, opened: 1 });
      expect(await subjects()).toEqual([subject]);
      await decide(subject, 'accept');
      for (const kind of ['changed', 'all'] as const) {
        expect(await run(kind)).toMatchObject({ faults: 0, opened: 0, cleared: 0 });
      }
      expect(await failingChecks(sales.app)).toEqual([]);
      await sales.dispute(order, { status: 'lost', fee: 0n });
      await sales.settle(order);
      expect(await run('changed')).toMatchObject({ faults: 1, opened: 1 });
      expect(await subjects()).toEqual([subject]);
    });

    it('who calls it fixed gets it back as long as it is not', async () => {
      const order = await sales.sale();
      await nudge(order);
      await run('all');
      await decide(`invariant:posting_sum:${order.orderId}`, 'resolve');
      expect(await run('all')).toMatchObject({ faults: 2, opened: 1 });
      expect(await subjects('resolved')).toEqual([`invariant:posting_sum:${order.orderId}`]);
    });

    it('reads what is true as they open it, and whose sale it is', async () => {
      const maya = await sales.streamer();
      const order = await sales.sale({ code: maya.code });
      await nudge(order);
      await run('all');
      const item = { kind: 'invariant', subject: `invariant:standing:${order.orderId}` } as const;
      const whose = {
        label: 'Streamer',
        value: { creator: maya.creatorId, text: expect.stringMatching(/^@sells_/) },
      };
      expect(await liveEvidence({ sql: sales.app, ...sources }, item)).toEqual([
        { heading: 'What it means', text: expect.stringContaining('all of N stands') },
        {
          heading: 'As it stands now',
          rows: [
            { label: 'Order', value: { code: order.orderId } },
            { label: 'The money', value: { text: 'Is with us' } },
            { label: 'Should stand', value: { cents: 2540 } },
            { label: 'Stands', value: { cents: 2539 } },
            whose,
          ],
        },
      ]);
      await nudge(order, 1);
      expect(await liveEvidence({ sql: sales.app, ...sources }, item)).toEqual([
        { heading: 'By now', text: expect.stringContaining('closes by itself'), rows: [whose] },
      ]);
      // One about a streamer or a payout leads to them as well.
      const [line] = await sales.sql<{ id: string }[]>`
        SELECT id FROM ledger_entries WHERE order_id = ${order.orderId} AND line = 'commission'
      `;
      const payoutId = await payOut(sales.sql, maya.creatorId, [line?.id ?? '']);
      for (const about of [`boosts:${maya.creatorId}`, `payout:${payoutId}`]) {
        const subject = `invariant:${about}`;
        expect(await liveEvidence({ sql: sales.app, ...sources }, { ...item, subject })).toEqual([
          { heading: 'By now', text: expect.any(String), rows: [whose] },
        ]);
      }
      // An item that none of the checks opened says only what it holds.
      for (const subject of ['invariant:nothing_to_share:x', `invariant:other:${order.orderId}`]) {
        expect(await liveEvidence({ sql: sales.app, ...sources }, { ...item, subject })).toEqual(
          [],
        );
      }
    });

    it('decides an item that a run would close at this moment', async () => {
      const order = await sales.sale();
      await nudge(order);
      await run('all');
      const [item] = await items();
      const id = item?.id ?? '';
      const by = { actor: 'system:ledger-checks', reason: 'x', now: sales.now };
      await sales.sql.begin(async (tx) => {
        await tx`SELECT FROM founder_queue_items WHERE id = ${id} FOR UPDATE`;
        expect(await clearQueueItem(sales.app, id, by)).toBe(false);
      });
      await decideQueueItem(sales.app, id, {
        ...{ founderId, decision: 'resolve', reason: 'Fixed.', now: sales.now },
      });
      expect(await clearQueueItem(sales.app, id, by)).toBe(false);
      expect((await getQueueItem(sales.app, id))?.outcome).toMatchObject({ by: 'founder' });
    });
  });

  it('leaves the items alone that something else opened', async () => {
    const order = await sales.sale({ fee: 2999n });
    expect(await subjects()).toEqual([`invariant:nothing_to_share:${order.orderId}`]);
    expect(await run('all')).toMatchObject({ faults: 0, cleared: 0 });
    expect(await subjects()).toHaveLength(1);
    expect(await failingChecks(sales.app)).toEqual([]);
  });

  it('may note its runs as the application, and not delete them', async () => {
    await run('all');
    await expect(sales.app`DELETE FROM ledger_check_runs`).rejects.toThrow(/permission denied/);
    await sales.sql`
      UPDATE ledger_check_runs SET began_at = now() + interval '1 day', finished_at = now() + interval '1 day'
    `;
    const later = await lastCheckRuns(sales.app);
    // Of two at once the later one counts.
    await run('all');
    expect(await lastCheckRuns(sales.app)).toEqual(later);
  });
});
