import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { releaseRiskySales } from './clearing';
import { seedOrder, seedStreamer, type OrderToSeed, type SeededOrder } from './fixtures';
import { settleOrder } from './settlement';
import { atOnce, settledCharge, useMigratedDatabase } from './test-helpers';

const PAID = new Date('2027-03-04T20:00:00Z');
/** Fourteen days later, to the second. */
const OVER = new Date('2027-03-18T20:00:00Z');

describe('sales that Radar called risky, when their window is over (plan 13, P28)', () => {
  const db = useMigratedDatabase();
  /** The application's own connections: letting go of a sale is a transaction of its own. */
  let app: postgres.Sql;
  beforeAll(() => {
    app = postgres(db.url, { max: 5, connection: { options: '-c role=sp_app' } });
  });
  afterAll(() => app.end({ timeout: 5 }));

  let made = 0;
  const streamer = () => seedStreamer(db.sql, `waits_${(made += 1)}`);
  /** Paid, settled and held for its risk. */
  const risky = async (wanted: OrderToSeed & { code: string }) => {
    const sale = { attribution: null, at: PAID, risk: 'elevated', ...wanted } as const;
    const order = await seedOrder(db.sql, sale);
    await settleOrder({ sql: app, clock: () => PAID }, order.orderId, settledCharge(order, 159n));
    return order;
  };
  const holds = async ({ orderId }: SeededOrder) =>
    (
      await db.sql`
        SELECT action, reason, actor, creator_id, created_at FROM hold_events
        WHERE order_id = ${orderId} ORDER BY created_at, id
      `
    ).map(({ action, reason, actor, creator_id: whose, created_at: at }) => [
      ...[action, reason, actor, whose, at],
    ]);
  const alerts = async (creatorId: string) =>
    (await db.sql`SELECT created_at FROM sale_events WHERE creator_id = ${creatorId}`).map(
      ({ created_at: at }) => at as Date,
    );
  const PLACED = ['place', 'radar_elevated', 'system:settlement', null, PAID];
  const RELEASED = ['release', 'radar_elevated', 'system:clearing', null, OVER];

  it('are held as they are paid, and let go once the window is over, with their alert', async () => {
    const { code, creatorId } = await streamer();
    const order = await risky({ code });
    expect(await holds(order)).toEqual([PLACED]);
    expect(await alerts(creatorId)).toEqual([]);

    expect(await releaseRiskySales(app, new Date(OVER.getTime() - 1))).toBe(0);
    expect(await holds(order)).toEqual([PLACED]);
    expect(await releaseRiskySales(app, OVER)).toBe(1);
    expect(await holds(order)).toEqual([PLACED, RELEASED]);
    expect(await alerts(creatorId)).toEqual([OVER]);
    expect(await releaseRiskySales(app, OVER)).toBe(0);
    expect(await alerts(creatorId)).toEqual([OVER]);
  });

  it('wait for the window of their own checkout, whatever it is today', async () => {
    const { code } = await streamer();
    const order = await risky({ code, terms: { refundWindowDays: 30 } });
    expect(await releaseRiskySales(app, OVER)).toBe(0);
    expect(await releaseRiskySales(app, new Date(PAID.getTime() + 30 * 86_400_000))).toBe(1);
    expect((await holds(order)).map(([action]) => action)).toEqual(['place', 'release']);
  });

  it('are let go once, also when two runs meet', async () => {
    const { code, creatorId } = await streamer();
    const { orderId } = await risky({ code });
    const runs = await atOnce(
      db.sql,
      (tx) => tx`SELECT FROM orders WHERE id = ${orderId} FOR UPDATE`,
      [1, 2, 3].map(() => () => releaseRiskySales(app, OVER)),
    );
    expect(runs.sort()).toEqual([0, 0, 1]);
    expect(await alerts(creatorId)).toHaveLength(1);
  });

  it('stay held when something came up while a run was looking at them', async () => {
    const { code } = await streamer();
    const order = await risky({ code });
    const [released] = await atOnce(
      db.sql,
      (tx) => tx`UPDATE orders SET fraud_warned_at = ${OVER} WHERE id = ${order.orderId}`,
      [() => releaseRiskySales(app, OVER)],
    );
    expect(released).toBe(0);
    expect(await holds(order)).toEqual([PLACED]);
  });

  describe('of what may have come in between,', () => {
    const dispute = (status: string) => async (orderId: string) => {
      await db.sql`
        INSERT INTO disputes (order_id, stripe_dispute_id, status, amount_cents)
        VALUES (${orderId}, ${`du_${orderId}`}, ${status}, 2699)
      `;
    };
    const refund = (status: string) => async (orderId: string) => {
      await db.sql`
        INSERT INTO refunds (order_id, amount_cents, path, status)
        VALUES (${orderId}, 2699, 'review', ${status})
      `;
    };
    /** The buyer paid twice, and the bank or we give the second payment back. */
    const second = (happen: (orderId: string) => Promise<void>) => async (orderId: string) => {
      const paymentIntentId = `pi_second_${orderId.slice(-8)}`;
      await db.sql`
        INSERT INTO second_payments (payment_intent_id, order_id, charge_id, total_cents, tax_cents, paid_at)
        VALUES (${paymentIntentId}, ${orderId}, ${`ch_second_${orderId.slice(-8)}`}, 2699, 0, ${PAID})
      `;
      await happen(orderId);
      for (const table of ['refunds', 'disputes']) {
        await db.sql`
          UPDATE ${db.sql(table)} SET second_payment_id = ${paymentIntentId} WHERE order_id = ${orderId}
        `;
      }
    };
    const stand = (status: string) => async (orderId: string) => {
      await db.sql`UPDATE orders SET status = ${status} WHERE id = ${orderId}`;
    };

    it.each([
      [
        'a stolen card',
        (id: string) => db.sql`
        UPDATE orders SET fraud_warned_at = ${PAID} WHERE id = ${id}`,
      ],
      ['a dispute that wants an answer', dispute('needs_response')],
      ['a dispute that the bank looks at', dispute('under_review')],
      ['a question by the bank', dispute('warning_needs_response')],
      ['a dispute that was lost', dispute('lost')],
      ['a refund on its way', refund('pending')],
      ['a refund that came through', stand('refunded')],
      ['a dispute that has the money', stand('disputed')],
    ])('%s keeps them held', async (_name, happen) => {
      const { code, creatorId } = await streamer();
      const order = await risky({ code });
      await happen(order.orderId);
      expect(await releaseRiskySales(app, OVER)).toBe(0);
      expect(await holds(order)).toEqual([PLACED]);
      expect(await alerts(creatorId)).toEqual([]);
    });

    it.each([
      ['a dispute that we won', dispute('won')],
      ['a question by the bank that came to nothing', dispute('warning_closed')],
      ['a refund that a founder has to decide on', refund('requested')],
      ['a second payment that the bank took back', second(dispute('lost'))],
      ['a second payment that is on its way back', second(refund('pending'))],
      ['a refund that a founder declined', refund('declined')],
    ])('%s does not', async (_name, happen) => {
      const { code, creatorId } = await streamer();
      const order = await risky({ code });
      await happen(order.orderId);
      expect(await releaseRiskySales(app, OVER)).toBe(1);
      expect(await holds(order)).toEqual([PLACED, RELEASED]);
      expect(await alerts(creatorId)).toHaveLength(1);
    });

    it('a part that went back ends this hold, and is no news for the overlay', async () => {
      const { code, creatorId } = await streamer();
      const order = await risky({ code });
      await stand('partially_refunded')(order.orderId);
      expect(await releaseRiskySales(app, OVER)).toBe(1);
      expect(await holds(order)).toEqual([PLACED, RELEASED]);
      expect(await alerts(creatorId)).toEqual([]);
    });
  });

  it('are only those that a streamer earns on, and not before the ledger has them', async () => {
    const { code, userId } = await streamer();
    const own = await risky({ code, buyer: { userId } });
    const nobodys = await seedOrder(db.sql, { attribution: null, at: PAID, risk: 'elevated' });
    await settleOrder({ sql: app, clock: () => PAID }, nobodys.orderId, null);
    expect([await holds(own), await holds(nobodys)]).toEqual([[], []]);

    const late = await seedOrder(db.sql, { code, attribution: null, at: PAID, risk: 'elevated' });
    // Whose sale it is does not wait for the card fee, and neither does the hold.
    await settleOrder({ sql: app, clock: () => PAID }, late.orderId, null);
    expect(await holds(late)).toEqual([PLACED]);
    expect(await releaseRiskySales(app, OVER)).toBe(0);
    await settleOrder({ sql: app, clock: () => OVER }, late.orderId, settledCharge(late, 159n));
    expect(await releaseRiskySales(app, OVER)).toBe(1);
  });
});
