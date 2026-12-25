import { randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { giveDownload } from './downloads';
import { seedOrder } from './fixtures';
import { boughtCopy, copyOf } from './library';
import { registerRelease, type NewRelease } from './releases';
import { unsignedRelease, useMigratedDatabase } from './test-helpers';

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

describe('what comes with a payment (plan 6.5)', () => {
  const db = useMigratedDatabase();
  const NOW = new Date('2027-06-01T18:00:00.000Z');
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

  let sequence = 0;
  const release = async (change: Partial<NewRelease>, published = true) => {
    sequence += 1;
    const sha256 = sequence.toString(16).padStart(64, '0');
    const registered = await registerRelease(
      app,
      unsignedRelease({
        sha256,
        manifestSeq: sequence,
        sizeBytes: sequence * 1_000_000,
        ...change,
      }),
      { founderId: randomUUID(), releaseTokenId: randomUUID(), now: NOW },
    );
    if (registered.status !== 'registered') throw new Error(registered.status);
    if (published) {
      await db.sql`
        UPDATE releases SET hash_verified_at = ${NOW}, published_at = ${NOW}
        WHERE id = ${registered.id}
      `;
    }
  };

  it('is the newest build of each system, and no build that is for others', async () => {
    const { orderId, entitlementId } = await seedOrder(db.sql);
    expect(await boughtCopy(app, orderId)).toEqual({
      licenceId: entitlementId,
      builds: [],
      endsWithdrawal: false,
    });
    await release({ version: '1.0.0' });
    await release({ version: '1.1.0' });
    await release({ version: '1.0.0', platform: 'macos' });
    await release({ version: '1.2.0' }, false);
    await release({ version: '1.3.0-beta.1', channel: 'playtest' });
    await release({ version: '1.4.0-rc.1', channel: 'early' });
    await release({ version: '7.0.0', game: 'cozy' });
    expect((await boughtCopy(app, orderId))?.builds).toEqual([
      { platform: 'windows', channel: 'stable', version: '1.1.0', sizeBytes: 2_000_000 },
      { platform: 'macos', channel: 'stable', version: '1.0.0', sizeBytes: 3_000_000 },
    ]);
  });

  it('is nothing before the money is there, on hold, or given back', async () => {
    for (const status of ['created', 'expired', 'failed', 'disputed', 'refunded'] as const) {
      const { orderId } = await seedOrder(db.sql, { status });
      expect(await boughtCopy(app, orderId), status).toBeNull();
    }
  });

  it('knows that the download ends the right to withdraw, until it has begun', async () => {
    const withdrawal = { consentedAt: NOW, version: '1.0' };
    const { orderId, entitlementId, buyerUserId } = await seedOrder(db.sql, { withdrawal });
    expect(await boughtCopy(app, orderId)).toMatchObject({ endsWithdrawal: true });
    const given = await app.begin((tx) =>
      giveDownload(
        tx,
        { presignGet: async () => 'https://builds.example.test/file' },
        {
          entitlementId: entitlementId ?? '',
          userId: buyerUserId,
          platform: 'windows',
          channel: 'stable',
        },
        NOW,
      ),
    );
    expect(given.status).toBe('given');
    expect(await boughtCopy(app, orderId)).toMatchObject({ endsWithdrawal: false });
  });
});
