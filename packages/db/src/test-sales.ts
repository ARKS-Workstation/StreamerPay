import { randomUUID } from 'node:crypto';

import type { TestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll } from 'vitest';

import { postBoost } from './boost';
import {
  seedOrder,
  seedStreamer,
  type OrderToSeed,
  type SeededOrder,
  type SeededStreamer,
} from './fixtures';
import { settleOrder, type Settlement } from './settlement';
import { settledCharge, useMigratedDatabase } from './test-helpers';

/**
 * Sales for the tests of what becomes of them: posted and changed by the code that does it in
 * production, as the application's own role, on a clock that the test sets.
 */

const DAY = 86_400_000;

/** One posting: its key, its kind, and for each line which one, whose, and how many cents. */
export interface PostedGroup {
  key: string;
  kind: string;
  lines: [line: string, whose: string, cents: number][];
}

/** A sale of plan 5.4, by who earns on it. */
export interface Example {
  name: string;
  with: { code?: boolean; referred?: boolean; boosted?: boolean; own?: boolean };
  /** The lines that take it back, all but the card fee: a line, whose, and how many cents. */
  takes: (whose: { maya: string; bo: string; publisher: string }) => [string, string, number][];
}

/** Every kind of sale there is, at the price and the fee of the plan's table, or without a code. */
export const EXAMPLES: Example[] = [
  {
    name: 'of a normal sale',
    with: { code: true },
    takes: ({ maya, publisher }) => [
      ['reversal', maya, -762],
      ['reversal', 'platform', -127],
      ['reversal', publisher, -1651],
    ],
  },
  {
    name: 'of a referred sale',
    with: { code: true, referred: true },
    takes: ({ maya, bo, publisher }) => [
      ['reversal', maya, -762],
      ['referral_reversal', bo, -127],
      ['reversal', publisher, -1651],
    ],
  },
  {
    name: 'of a boosted sale',
    with: { code: true, boosted: true },
    takes: ({ maya, publisher }) => [
      ['reversal', maya, -762],
      ['reversal', 'platform', -127],
      ['reversal', publisher, -1651],
      ['reversal', maya, -508],
      ['reversal', publisher, 508],
    ],
  },
  {
    name: 'of a boosted and referred sale',
    with: { code: true, referred: true, boosted: true },
    takes: ({ maya, bo, publisher }) => [
      ['reversal', maya, -762],
      ['referral_reversal', bo, -127],
      ['reversal', publisher, -1651],
      ['reversal', maya, -508],
      ['reversal', publisher, 508],
    ],
  },
  {
    name: 'of a streamer’s own purchase',
    with: { code: true, own: true },
    takes: ({ publisher }) => [
      ['reversal', 'platform', -127],
      ['reversal', publisher, -2413],
    ],
  },
  {
    name: 'without a code',
    with: {},
    takes: ({ publisher }) => [
      ['reversal', 'platform', -142],
      ['reversal', publisher, -2698],
    ],
  },
];

export class Sales {
  now = new Date('2027-03-04T20:00:00Z');
  /** The application's own connections: settling is a transaction of its own. */
  app!: postgres.Sql;
  private made = 0;

  constructor(readonly db: TestDatabase) {}

  /** As the owner of the tables, for what only a test does. */
  get sql(): postgres.Sql {
    return this.db.sql;
  }

  later(days: number): Date {
    this.now = new Date(this.now.getTime() + days * DAY);
    return this.now;
  }

  streamer(invitedBy?: SeededStreamer): Promise<SeededStreamer> {
    const handle = `sells_${(this.made += 1)}_${randomUUID().slice(0, 4)}`;
    return seedStreamer(this.sql, handle, invitedBy ? { invitedBy } : {});
  }

  /** An order that is paid now, and that nobody has settled. */
  paid(wanted: OrderToSeed = {}): Promise<SeededOrder> {
    return seedOrder(this.sql, { attribution: null, at: this.now, ...wanted });
  }

  /** Settles an order with what Stripe took for the card, if it has said so. */
  settle(order: SeededOrder, fee: bigint | null = null): Promise<Settlement> {
    const charge = fee === null ? null : settledCharge(order, fee);
    return settleOrder({ sql: this.app, clock: () => this.now }, order.orderId, charge);
  }

  /** An order that is paid now, with its sale in the ledger. */
  async sale({ fee = 159n, ...wanted }: OrderToSeed & { fee?: bigint } = {}): Promise<SeededOrder> {
    const order = await this.paid(wanted);
    await this.settle(order, fee);
    return order;
  }

  /** One of `EXAMPLES`, sold and settled now. */
  async example({ with: { code, referred, boosted, own } }: Example) {
    const bo = await this.streamer();
    const maya = await this.streamer(referred ? bo : undefined);
    const order = await this.sale({
      ...(code ? { code: maya.code } : {}),
      ...(own ? { buyer: { userId: maya.userId } } : {}),
    });
    if (boosted) await this.boost(order);
    const publisher = await this.publisher(order);
    return { order, maya: maya.creatorId, bo: bo.creatorId, publisher };
  }

  /**
   * Puts down a dispute as Stripe's word leaves it, or what became of the one with that `id`: the bank
   * has all of the money and Stripe took its fee, unless said.
   */
  async dispute(
    { orderId }: SeededOrder,
    {
      id = `du_${randomUUID().slice(0, 13)}`,
      status = 'needs_response',
      taken = true,
      fee = 1500n,
      returned = 0n,
      cents = null,
      secondPaymentId = null,
    }: Partial<{
      id: string;
      status: string;
      taken: boolean;
      fee: bigint;
      returned: bigint;
      cents: bigint | null;
      secondPaymentId: string | null;
    }> = {},
  ): Promise<string> {
    const outcome = status === 'won' || status === 'lost' ? status : null;
    await this.sql`
      INSERT INTO disputes (order_id, second_payment_id, stripe_dispute_id, status, outcome,
        amount_cents, taken_cents, fee_cents, fee_returned_cents, created_at, updated_at)
      SELECT id, ${secondPaymentId}, ${id}, ${status}, ${outcome},
        coalesce(${cents?.toString() ?? null}::bigint, total_cents),
        CASE WHEN ${taken} THEN coalesce(${cents?.toString() ?? null}::bigint, total_cents) ELSE 0 END,
        ${fee.toString()}, ${returned.toString()}, ${this.now}, ${this.now}
      FROM orders WHERE id = ${orderId}
      ON CONFLICT (stripe_dispute_id) DO UPDATE SET status = excluded.status,
        outcome = excluded.outcome, taken_cents = excluded.taken_cents,
        fee_cents = excluded.fee_cents, fee_returned_cents = excluded.fee_returned_cents,
        updated_at = excluded.updated_at
    `;
    return id;
  }

  /** Puts down a refund as Stripe's word leaves it: all of the money, and there, unless said. */
  async refund(
    { orderId }: SeededOrder,
    { cents, status = 'succeeded' }: { cents?: bigint; status?: string } = {},
  ): Promise<{ id: string; stripeId: string }> {
    const stripeId = `re_${randomUUID().slice(0, 13)}`;
    const [row] = await this.sql<{ id: string }[]>`
      INSERT INTO refunds (order_id, stripe_refund_id, amount_cents, path, status, created_at, updated_at)
      SELECT id, ${stripeId}, coalesce(${cents?.toString() ?? null}::bigint, total_cents), 'external',
        ${status}, ${this.now}, ${this.now}
      FROM orders WHERE id = ${orderId} RETURNING id
    `;
    return { id: row?.id ?? '', stripeId };
  }

  /** The bank sent a refund back, or `canceled`: somebody at Stripe took it back in time. */
  async sentBack({ id }: { id: string }, status = 'failed'): Promise<void> {
    await this.sql`
      UPDATE refunds SET status = ${status}, updated_at = ${this.now} WHERE id = ${id}
    `;
  }

  /**
   * Puts `n` more orders down that are like this one, each of a buyer of its own, with these columns
   * changed: for what is counted over many. The ledger has nothing of them.
   */
  async like(
    { orderId }: Pick<SeededOrder, 'orderId'>,
    n: number,
    change: Record<string, string | null> = {},
  ): Promise<string[]> {
    const rows = await this.sql<{ id: string }[]>`
      WITH buyers AS (
        INSERT INTO users (email, email_normalized)
        SELECT address, address FROM (
          SELECT 'many_' || gen_random_uuid() || '@buyers.test' AS address
          FROM generate_series(1, ${n})
        ) made RETURNING id
      )
      INSERT INTO orders
      SELECT (jsonb_populate_record(o, jsonb_build_object(
        'id', gen_random_uuid(), 'buyer_user_id', b.id, 'stripe_payment_intent_id', 'pi_' || b.id,
        'stripe_charge_id', 'ch_' || b.id, 'stripe_checkout_session_id', 'cs_' || b.id,
        'stripe_balance_transaction_id', 'txn_' || b.id, 'card_fingerprint', 'fp_' || b.id
      ) || ${this.sql.json(change)}::jsonb)).*
      FROM orders o, buyers b WHERE o.id = ${orderId}
      RETURNING id
    `;
    return rows.map(({ id }) => id);
  }

  /** Refunds all of an order and settles it. */
  async refundAll(order: SeededOrder): Promise<Settlement> {
    await this.refund(order);
    return this.settle(order);
  }

  /** The launch boost of a sale (plan 5.3), in the streamer's next free slot, whatever its date. */
  async boost({ orderId }: SeededOrder): Promise<void> {
    await this.app.begin(async (tx) => {
      const [next] = await tx<{ creatorId: string; slot: number }[]>`
        SELECT k.creator_id AS "creatorId", (
          SELECT count(*)::int + 1 FROM creator_boosts b WHERE b.creator_id = k.creator_id
        ) AS slot
        FROM orders o JOIN creator_codes k ON k.id = o.creator_code_id WHERE o.id = ${orderId}
      `;
      const { creatorId = '', slot = 0 } = next ?? {};
      await postBoost(tx, { orderId, creatorId, slot, now: this.now });
    });
  }

  /** Everything that was posted for an order, oldest first. */
  async groups({ orderId }: Pick<SeededOrder, 'orderId'>): Promise<PostedGroup[]> {
    return this.sql<PostedGroup[]>`
      SELECT g.idempotency_key AS key, g.kind, jsonb_agg(
        jsonb_build_array(e.line, coalesce(e.account_id::text, e.account_type), e.amount_cents)
        ORDER BY e.position) AS lines
      FROM ledger_entry_groups g JOIN ledger_entries e ON e.entry_group_id = g.id
      WHERE g.order_id = ${orderId} GROUP BY g.id ORDER BY g.id
    `;
  }

  /** What an order leaves on each account, whatever was posted for it. */
  async sums({ orderId }: Pick<SeededOrder, 'orderId'>): Promise<Record<string, number>> {
    const rows = await this.sql<{ whose: string; cents: number }[]>`
      SELECT coalesce(account_id::text, account_type) AS whose, sum(amount_cents)::int AS cents
      FROM ledger_entries WHERE order_id = ${orderId} GROUP BY 1
    `;
    return Object.fromEntries(rows.map(({ whose, cents }) => [whose, cents]));
  }

  /** What is left of each line of an order that somebody can earn on. */
  async standing({ orderId }: Pick<SeededOrder, 'orderId'>): Promise<number[]> {
    const rows = await this.sql<{ cents: string }[]>`
      SELECT remaining AS cents FROM ledger_order_originals(${orderId})
    `;
    return rows.map(({ cents }) => Number(cents));
  }

  async publisher({ gameId }: Pick<SeededOrder, 'gameId'>): Promise<string> {
    const [game] = await this.sql<{ id: string }[]>`
      SELECT publisher_id AS id FROM games WHERE id = ${gameId}
    `;
    return game?.id ?? '';
  }
}

/** The calling file's sales, ready before its first test. */
export function useSales(): Sales {
  const sales = new Sales(useMigratedDatabase());
  beforeAll(() => {
    sales.app = postgres(sales.db.url, { max: 5, connection: { options: '-c role=sp_app' } });
  });
  afterAll(() => sales.app.end({ timeout: 5 }));
  return sales;
}
