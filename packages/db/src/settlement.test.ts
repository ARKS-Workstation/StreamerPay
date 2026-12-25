import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { seedOrder, seedStreamer } from './fixtures';
import { unsettledPages } from './payments';
import { settleOrder } from './settlement';
import { atOnce, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-03-04T20:00:00Z');

describe('settling a paid order (plan 5, 6.2)', () => {
  const db = useMigratedDatabase();
  /** The application's own connections: settling is a transaction of its own. */
  let app: postgres.Sql;
  beforeAll(() => {
    app = postgres(db.url, { max: 5, connection: { options: '-c role=sp_app' } });
  });
  afterAll(() => app.end({ timeout: 5 }));

  let made = 0;
  const streamer = () => seedStreamer(db.sql, `settles_${(made += 1)}`);
  const settle = (orderId: string) => settleOrder({ sql: app, clock: () => NOW }, orderId);
  const eventsOf = (creatorId: string) => db.sql`
    SELECT s.number, g.slug, s.kind, s.is_test, s.created_at
    FROM sale_events s JOIN games g ON g.id = s.game_id WHERE s.creator_id = ${creatorId}
    ORDER BY s.number
  `;

  it('decides whose sale it is, once, and tells the streamer’s overlay of it', async () => {
    const { code, creatorId } = await streamer();
    const { orderId } = await seedOrder(db.sql, { code, game: 'cozy', attribution: null });
    expect(await settle(orderId)).toEqual({ attributed: 'credited' });
    expect(await settle(orderId)).toEqual({ attributed: null });
    expect(await eventsOf(creatorId)).toEqual([
      { number: 1, slug: 'cozy', kind: 'sale', is_test: false, created_at: NOW },
    ]);
  });

  it('does it once also when several jobs settle one order at once', async () => {
    const { code, creatorId } = await streamer();
    const { orderId } = await seedOrder(db.sql, { code, attribution: null });
    const settled = await atOnce(
      db.sql,
      (tx) => tx`SELECT FROM orders WHERE id = ${orderId} FOR UPDATE`,
      [1, 2, 3, 4].map(() => () => settle(orderId)),
    );
    expect(settled.filter(({ attributed }) => attributed !== null)).toHaveLength(1);
    expect(await eventsOf(creatorId)).toHaveLength(1);
  });

  it('gives a streamer’s sales their numbers one after the other, however close they come', async () => {
    const { code, creatorId } = await streamer();
    const orders = await Promise.all(
      ['horror', 'cozy', 'szr', 'horror'].map((game) =>
        seedOrder(db.sql, { code, game, attribution: null }),
      ),
    );
    await Promise.all(orders.map(({ orderId }) => settle(orderId)));
    expect((await eventsOf(creatorId)).map(({ number }) => Number(number))).toEqual([1, 2, 3, 4]);
  });

  it('tells no overlay of a sale that is nobody’s, or that was given back already', async () => {
    const { code, creatorId, userId } = await streamer();
    const own = await seedOrder(db.sql, { code, attribution: null, buyer: { userId } });
    const without = await seedOrder(db.sql, { attribution: null });
    const refunded = await seedOrder(db.sql, { code, attribution: null, status: 'refunded' });
    expect(await settle(own.orderId)).toEqual({ attributed: 'self_purchase' });
    expect(await settle(without.orderId)).toEqual({ attributed: 'no_code' });
    expect(await settle(refunded.orderId)).toEqual({ attributed: 'credited' });
    expect(await eventsOf(creatorId)).toEqual([]);
  });

  it('still credits a streamer who has gone since: the sale is theirs, and no overlay is left', async () => {
    const [suspended, closed] = [await streamer(), await streamer()];
    const settledFor = async ({ code, creatorId }: typeof closed, status: string) => {
      const { orderId } = await seedOrder(db.sql, { code, attribution: null });
      await db.sql`UPDATE creators SET status = ${status} WHERE id = ${creatorId}`;
      const { attributed } = await settle(orderId);
      return [attributed, (await eventsOf(creatorId)).length];
    };
    expect(await settledFor(suspended, 'suspended')).toEqual(['credited', 1]);
    expect(await settledFor(closed, 'closed')).toEqual(['credited', 0]);
  });

  it('leaves alone what nobody paid for, or paid for a second time', async () => {
    const { code } = await streamer();
    const stands = await seedOrder(db.sql, { code, attribution: null });
    const twice = await seedOrder(db.sql, {
      code,
      status: 'expired',
      buyer: { userId: stands.buyerUserId },
    });
    await db.sql`
      UPDATE orders SET total_cents = 2699, tax_cents = 0, stripe_payment_intent_id = 'pi_twice',
        duplicate_of = ${stands.orderId} WHERE id = ${twice.orderId}
    `;
    const open = await seedOrder(db.sql, { code, status: 'created' });
    for (const { orderId } of [twice, open]) {
      expect(await settle(orderId)).toEqual({ attributed: null });
      expect(await db.sql`SELECT attribution FROM orders WHERE id = ${orderId}`).toEqual([
        { attribution: null },
      ]);
    }
    expect(await settle('018f0000-0000-7000-8000-000000000000')).toEqual({ attributed: null });
  });

  it('finds the paid orders that nobody has settled, the longest paid first', async () => {
    const at = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
    await db.sql`UPDATE orders SET attribution = 'no_code' WHERE attribution IS NULL AND paid_at IS NOT NULL`;
    const [young, old, older] = [
      await seedOrder(db.sql, { attribution: null, at: at(4) }),
      await seedOrder(db.sql, { attribution: null, at: at(20) }),
      await seedOrder(db.sql, { attribution: null, at: at(30) }),
    ];
    await seedOrder(db.sql, { at: at(30) });
    await seedOrder(db.sql, { status: 'created', at: at(30) });
    const found = (limit: number) => unsettledPages(app, at(5), limit);
    expect(await found(10)).toEqual([
      { orderId: older.orderId, checkoutId: older.checkoutId },
      { orderId: old.orderId, checkoutId: old.checkoutId },
    ]);
    expect(await found(1)).toHaveLength(1);
    await settle(older.orderId);
    expect((await found(10)).map(({ orderId }) => orderId)).toEqual([old.orderId]);
    expect(young.orderId).toEqual(expect.any(String));
  });
});
