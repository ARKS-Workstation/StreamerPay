import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { findBatches, findOrders } from './console-search';
import { seedPaidOrder, useMigratedDatabase } from './test-helpers';

/** What the command palette looks up (design 7.2), as the app's role. */
describe('the console’s search', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  let ids: string[] = [];

  beforeAll(async () => {
    app = postgres(db.url, {
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    const first = await seedPaidOrder(db.sql, 'first');
    const second = await seedPaidOrder(db.sql, 'second', { codeOf: first });
    ids = [first.orderId, second.orderId];
    await db.sql`INSERT INTO payout_batches (period) VALUES ('2027-02-01'), ('2027-03-01'), ('2028-02-01')`;
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  const found = async (typed: string) => (await findOrders(app, typed, 5)).map(({ id }) => id);

  it('finds an order by its ID, as a receipt shows it or as somebody types it', async () => {
    const [id = ''] = ids;
    const [order] = await findOrders(app, ` ${id.toUpperCase()} `, 5);
    expect(order).toMatchObject({ id, status: 'paid', game: expect.any(String) });
    expect(order?.at).toBeInstanceOf(Date);
    const [buyer] = await db.sql<{ id: string }[]>`
      SELECT buyer_user_id AS id FROM orders WHERE id = ${id}
    `;
    expect(order?.buyerId).toBe(buyer?.id);
    expect(await found(id.replace(/-/g, ''))).toEqual([id]);
    expect(await found(id.slice(0, 20))).toContain(id);
  });

  it('finds those whose ID begins like that, the newest first', async () => {
    const start = (ids[0] ?? '').slice(0, 8);
    // Both were made within the minute that these digits stand for, unless it was just over.
    const both = await found(start);
    expect(both).toEqual(
      [...ids]
        .sort()
        .reverse()
        .filter((id) => id.startsWith(start)),
    );
    expect(await findOrders(app, start, 1)).toHaveLength(1);
  });

  it('looks up nothing for what cannot be an ID', async () => {
    const [id = ''] = ids;
    for (const typed of ['', 'maya', id.slice(0, 7), 'g'.repeat(32), '%%%%%%%%', `${id}0`]) {
      expect({ typed, found: await found(typed) }).toEqual({ typed, found: [] });
    }
  });

  it('finds a payout batch by its month, however it is written', async () => {
    const months = async (typed: string) =>
      (await findBatches(app, typed, 5)).map(({ month }) => month);
    expect(await months('2027-02')).toEqual(['2027-02']);
    expect(await months('2027')).toEqual(['2027-03', '2027-02']);
    expect(await months('feb')).toEqual(['2028-02', '2027-02']);
    expect(await months('March 2027')).toEqual(['2027-03']);
    expect(await months('')).toEqual([]);
    expect(await months('%')).toEqual([]);
    expect(await findBatches(app, '2028', 5)).toMatchObject([{ status: 'draft' }]);
  });
});
