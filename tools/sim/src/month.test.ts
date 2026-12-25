import { useTestDatabase } from '@sp/testing';
import type postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { runMonth, type MonthResult } from './month';
import { reconcile } from './reconcile';
import { monthReport } from './report';
import { EACH_ONCE } from './stories';

/** A whole month, with a database that every migration is applied to first, on a busy machine. */
const MONTH_MS = 600_000;
/** Long after today: what the database dates by itself comes before it. */
const FROM = new Date('2035-01-01T00:00:00Z');

describe('a simulated month (plan 15, M2 exit)', () => {
  const db = useTestDatabase();
  let month: MonthResult;

  beforeAll(async () => {
    month = await runMonth({
      ...{ databaseUrl: db.url, sales: EACH_ONCE.length + 6, seed: 2027, from: FROM },
      eachOnce: true,
    });
  }, MONTH_MS);
  afterAll(async () => {
    await month?.world.close();
  }, MONTH_MS);

  it('has everything in it that can happen to a sale, and nothing is unmatched', () => {
    const { books, tally } = month;
    expect(books.unmatched).toEqual([]);
    expect(books.cash.at(-1)).toEqual({ label: 'Difference', cents: 0n });
    expect(new Set(EACH_ONCE.map(({ kind }) => tally.get(kind) ?? 0))).not.toContain(0);
    for (const what of [
      ...['refunds sent back by the bank', 'bought again after a refund', 'disputes: won'],
      ...['disputes: lost', 'disputes: only a question', 'leaves', 'tells us: not_working'],
      ...['the rules say: approved', 'the rules say: decline', 'the rules say: sync'],
    ]) {
      expect(tally.get(what), what).toBeGreaterThan(0);
    }
    expect(books.compared.payments).toBeGreaterThanOrEqual(EACH_ONCE.length);
    expect(books.compared.disputes).toBeGreaterThanOrEqual(7);
  });

  it('pays streamers, inviters and boosts, and holds what is risky', async () => {
    const lines = await db.sql<{ line: string; cents: string }[]>`
      SELECT line, sum(amount_cents) AS cents FROM ledger_entries GROUP BY line
    `;
    const names = lines.map(({ line }) => line);
    expect(names).toEqual(
      expect.arrayContaining([
        ...['commission', 'referral', 'platform_share', 'publisher_share', 'boost', 'reversal'],
        ...['referral_reversal', 'unreturned_fee', 'dispute_fee', 'dispute_fee_returned'],
      ]),
    );
    const reasons = await db.sql<{ reasons: string[] }[]>`
      SELECT DISTINCT attribution_reasons AS reasons FROM orders WHERE attribution = 'self_purchase'
    `;
    expect(new Set(reasons.flatMap((row) => row.reasons))).toEqual(
      new Set(['card', 'device', 'ip']),
    );
    const holds = await db.sql<{ reason: string; action: string }[]>`
      SELECT DISTINCT reason, action FROM hold_events WHERE reason = 'radar_elevated'
    `;
    expect(holds).toHaveLength(2);
  });

  it('finds by itself the payment that Stripe never told us of, and gives it back', async () => {
    expect(month.world.deliveries.lost).toBeGreaterThanOrEqual(1);
    // Whoever paid twice has the second payment again, and no founder had to look (M2.8, M2.33).
    const [twice] = await db.sql<{ payments: number; returned: number }[]>`
      SELECT count(*)::int AS payments,
        count(*) FILTER (WHERE EXISTS (
          SELECT FROM refunds r WHERE r.second_payment_id = s.payment_intent_id AND r.status = 'succeeded'
        ))::int AS returned FROM second_payments s
    `;
    expect(twice?.payments).toBeGreaterThanOrEqual(3);
    expect(twice?.returned).toBe(twice?.payments);
    const items = await db.sql`
      SELECT subject FROM founder_queue_items WHERE kind IN ('reconciliation', 'invariant')
    `;
    expect([...items]).toEqual([]);
  });

  it('gives a sale to its streamer after all, and takes one back, as a founder says (M2.24)', async () => {
    const corrected = await db.sql<{ was: string; is: string; streamers: string }[]>`
      SELECT c.was, c.attribution AS is, (
        SELECT coalesce(sum(amount_cents), 0) FROM ledger_entries e
        WHERE e.order_id = c.order_id AND e.account_type = 'creator'
      ) AS streamers
      FROM order_corrections c ORDER BY was
    `;
    expect(corrected).toMatchObject([
      { was: 'credited', is: 'fraud', streamers: '0' },
      { was: 'self_purchase', is: 'credited' },
    ]);
    expect(Number(corrected[1]?.streamers)).toBeGreaterThan(0);
  });

  it('writes to every buyer, and brings to the founders what needs a person', async () => {
    const mails = await db.sql<{ template: string }[]>`
      SELECT DISTINCT template_id AS template FROM messages WHERE sent_at IS NOT NULL
    `;
    expect(mails.map(({ template }) => template)).toEqual(
      expect.arrayContaining(['receipt', 'refund', 'refund-failed']),
    );
    const items = await db.sql<{ kind: string; items: number; byRule: number }[]>`
      SELECT kind, count(*)::int AS items, count(*) FILTER (WHERE status = 'defaulted')::int AS "byRule"
      FROM founder_queue_items GROUP BY kind
    `;
    const came = Object.fromEntries(items.map(({ kind, items: many }) => [kind, many]));
    expect(came).toMatchObject({ failed_refund: 3, partial_refund: 3 });
    expect(came.review_refund).toBeGreaterThanOrEqual(3);
    expect(monthReport(month)).toContain('Nothing is unmatched');
  });

  /** Changes something behind the back of every rule of the database, looks, and puts it back. */
  async function spoiled(
    change: (tx: postgres.TransactionSql) => Promise<unknown>,
  ): Promise<string[]> {
    const { world } = month;
    const undo = new Error('undo');
    let found: string[] = [];
    await world.sql
      .begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await change(tx);
        const looking = Object.create(world, { sql: { value: tx } }) as typeof world;
        ({ unmatched: found } = await reconcile(looking));
        throw undo;
      })
      .catch((error: unknown) => {
        if (error !== undo) throw error;
      });
    return found;
  }

  it(
    'notices a cent, a row and a licence that are not as they should be',
    async () => {
      const paid = `SELECT id FROM orders WHERE status = 'paid' AND attribution = 'credited' AND fee_cents > 0 ORDER BY id LIMIT 1`;
      const [order] = await db.sql.unsafe<{ id: string }[]>(paid);
      const id = order?.id ?? '';
      const cases: [string, (tx: postgres.TransactionSql) => Promise<unknown>, RegExp][] = [
        [
          'a commission of a cent more',
          (tx) => tx`
          UPDATE ledger_entries SET amount_cents = amount_cents + 1
          WHERE order_id = ${id} AND line = 'commission'`,
          /^order .+: we say \$/,
        ],
        [
          'another card fee than Stripe took',
          (tx) => tx`
          UPDATE orders SET fee_cents = fee_cents + 1, n_cents = n_cents - 1 WHERE id = ${id}`,
          /card fee/,
        ],
        [
          'a sale that the ledger lacks',
          (tx) => tx`DELETE FROM ledger_entries WHERE order_id = ${id}`,
          /^order /,
        ],
        [
          'a payment that belongs to nobody',
          (tx) => tx`UPDATE orders SET stripe_charge_id = 'ch_other' WHERE id = ${id}`,
          /has nothing on our side/,
        ],
        ['a refund without its row', (tx) => tx`DELETE FROM refunds`, /has no row of ours/],
        ['a dispute without its row', (tx) => tx`DELETE FROM disputes`, /has no row of ours/],
        [
          'a buyer without their licence',
          (tx) => tx`
          UPDATE entitlements SET status = 'revoked', revoked_at = now() WHERE order_id = ${id}`,
          /^the licence of order/,
        ],
        [
          'a boost that was not given',
          (tx) => tx`DELETE FROM creator_boosts WHERE slot = 1`,
          /lacks its boost/,
        ],
        [
          'an event that nobody handled',
          (tx) => tx`UPDATE stripe_events SET processed_at = NULL`,
          /events from Stripe that nobody handled/,
        ],
      ];
      for (const [what, change, says] of cases) {
        const found = await spoiled(change);
        expect(
          found.some((one) => says.test(one)),
          `${what}: ${found.slice(0, 5).join('; ')}`,
        ).toBe(true);
      }
      // And with nothing changed there is nothing to say.
      expect(await spoiled(async () => undefined)).toEqual([]);
    },
    MONTH_MS,
  );

  it('notices money at Stripe that never reached us', async () => {
    const { world } = month;
    const account = world.standIn.accountFee(35);
    const stray = { ...account, id: 'txn_stray', type: 'charge', source: 'ch_stray' } as const;
    world.standIn.transactions.set(stray.id, stray);
    const { unmatched } = await reconcile(world);
    world.standIn.transactions.delete(stray.id);
    world.standIn.transactions.delete(account.id);
    expect(unmatched).toContain(
      'charge txn_stray at Stripe, about ch_stray, has nothing on our side',
    );
  });
});
