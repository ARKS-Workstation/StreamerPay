import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { seedOrder } from './fixtures';
import { copyOf } from './library';
import { useMigratedDatabase } from './test-helpers';

/** Which copy of a game somebody has (plan 6.1 step 3, 6.2), as the app role. */
describe('the copy of a game somebody has', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;

  beforeAll(() => {
    app = postgres(db.url, {
      prepare: false,
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  const give = (userId: string, kind: 'creator' | 'review', status = 'active') => db.sql`
    INSERT INTO entitlements (user_id, game_id, kind, status, revoked_at)
    SELECT ${userId}, id, ${kind}, ${status}, ${status === 'revoked' ? new Date() : null}
    FROM games WHERE slug = 'horror'
  `;

  it('AT-27 is a bought one while it lives, on hold in a dispute too', async () => {
    for (const status of ['paid', 'partially_refunded', 'disputed'] as const) {
      const { buyerUserId } = await seedOrder(db.sql, { status });
      expect(await copyOf(app, buyerUserId, 'horror'), status).toBe('bought');
      // Only that game, and only theirs.
      expect(await copyOf(app, buyerUserId, 'cozy'), status).toBeNull();
    }
  });

  it('is gone with a refund or a lost dispute, and was never there without a payment', async () => {
    for (const status of ['refunded', 'dispute_lost', 'created', 'expired', 'failed'] as const) {
      const { buyerUserId } = await seedOrder(db.sql, { status });
      expect(await copyOf(app, buyerUserId, 'horror'), status).toBeNull();
    }
  });

  it('is a free one until they buy the game, and none once we took it back', async () => {
    const { buyerUserId } = await seedOrder(db.sql, { status: 'expired' });
    await give(buyerUserId, 'review', 'revoked');
    expect(await copyOf(app, buyerUserId, 'horror')).toBeNull();
    await give(buyerUserId, 'creator');
    expect(await copyOf(app, buyerUserId, 'horror')).toBe('free');
    await seedOrder(db.sql, { buyer: { userId: buyerUserId } });
    expect(await copyOf(app, buyerUserId, 'horror')).toBe('bought');
  });

  it('is nobody’s in a game that is not there', async () => {
    const { buyerUserId } = await seedOrder(db.sql);
    expect(await copyOf(app, buyerUserId, 'none')).toBeNull();
  });
});
