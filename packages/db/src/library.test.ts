import { randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { giveDownload } from './downloads';
import { seedOrder, seedStreamer } from './fixtures';
import { boughtCopy, copyOf, libraryOf } from './library';
import { PROVEN_SELLER_EVENT } from './perks';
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

  it('is an ended one for as long as we have the money of a copy whose licence we ended', async () => {
    const { buyerUserId, entitlementId, orderId } = await seedOrder(db.sql);
    await db.sql`
      UPDATE entitlements SET status = 'revoked', stopped = 'ended', revoked_at = now()
      WHERE id = ${entitlementId}
    `;
    await give(buyerUserId, 'creator');
    for (const [status, copy] of [
      ['paid', 'ended'],
      ['partially_refunded', 'ended'],
      ['disputed', 'ended'],
      // The money is back: they can buy the game again.
      ['refunded', 'free'],
      ['dispute_lost', 'free'],
    ] as const) {
      await db.sql`UPDATE orders SET status = ${status} WHERE id = ${orderId}`;
      expect(await copyOf(app, buyerUserId, 'horror'), status).toBe(copy);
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

  describe('everything somebody has', () => {
    const HORROR = [
      { platform: 'windows', channel: 'stable', version: '1.1.0' },
      { platform: 'macos', channel: 'stable', version: '1.0.0' },
    ];
    const copy = async (
      userId: string,
      kind: 'creator' | 'playtest' | 'review',
      { game = 'horror', status = 'active' } = {},
    ): Promise<string> => {
      const [made] = await db.sql<{ id: string }[]>`
        INSERT INTO entitlements (user_id, game_id, kind, status, revoked_at)
        SELECT ${userId}, id, ${kind}, ${status}, ${status === 'revoked' ? NOW : null}
        FROM games WHERE slug = ${game} RETURNING id
      `;
      return made?.id ?? '';
    };
    const device = (licenceId: string | null, name: string, daysAgo = 0) => db.sql`
      INSERT INTO devices (entitlement_id, user_id, game_id, install_id, platform, device_name,
                           first_seen, last_seen)
      SELECT id, user_id, game_id, ${randomUUID()}, 'windows', ${name},
             ${new Date('2027-01-01')}, ${new Date(NOW.getTime() - daysAgo * 86_400_000)}
      FROM entitlements WHERE id = ${licenceId}
      RETURNING id
    `;
    const versions = (game: { builds: readonly object[] } | undefined) =>
      game?.builds.map((build) => {
        const { platform, channel, version } = build as Record<string, unknown>;
        return { platform, channel, version };
      });

    it('is a bought game with its builds, its devices and what was paid for', async () => {
      const { buyerUserId, entitlementId, orderId } = await seedOrder(db.sql, { at: NOW });
      await device(entitlementId, 'Old laptop', 30);
      await device(entitlementId, 'Office PC');
      const [gone] = await device(entitlementId, 'Sold');
      await db.sql`UPDATE devices SET removed_at = last_seen WHERE id = ${gone?.id}`;
      const [game, ...others] = await libraryOf(app, buyerUserId);
      expect(others).toEqual([]);
      expect(game).toMatchObject({
        slug: 'horror',
        title: 'Horror game',
        capsule: null,
        state: 'ready',
        kind: 'purchase',
        devices: [
          { id: expect.any(String), name: 'Office PC', platform: 'windows', lastSeenAt: NOW },
          { name: 'Old laptop' },
        ],
        placesTaken: 2,
        endsWithdrawal: false,
        playtestEndsAt: null,
        order: { id: orderId, paidAt: NOW },
        endedAt: null,
      });
      expect(versions(game)).toEqual(HORROR);
      expect(new Set(game?.builds.map(({ licenceId }) => licenceId))).toEqual(
        new Set([entitlementId]),
      );
      expect(await libraryOf(app, randomUUID())).toEqual([]);
    });

    it('is one game, however many copies of it somebody has', async () => {
      const { userId, creatorId } = await seedStreamer(db.sql, 'maya');
      await db.sql`
        INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, verified_via)
        VALUES (${creatorId}, 'twitch', '1', 'Maya', 'oauth')
      `;
      await db.sql`UPDATE creators SET tier = 'full' WHERE id = ${creatorId}`;
      const { buyerUserId, entitlementId } = await seedOrder(db.sql, {
        buyer: { userId },
        withdrawal: { consentedAt: NOW, version: '1.0' },
      });
      await copy(buyerUserId, 'creator');
      const playtest = await copy(buyerUserId, 'playtest');
      const playtestEndsAt = new Date('2027-05-01T12:00:00Z');
      await db.sql`UPDATE games SET playtest_ends_at = ${playtestEndsAt} WHERE slug = 'horror'`;
      await device(entitlementId, 'From before');
      await device(playtest, 'Playtest PC', 1);
      const [game, ...others] = await libraryOf(app, buyerUserId);
      expect(others).toEqual([]);
      // An activation takes the playtest's copy first, and that has one device.
      expect(game).toMatchObject({ kind: 'playtest', placesTaken: 1, endsWithdrawal: true });
      expect(game?.playtestEndsAt).toEqual(playtestEndsAt);
      expect(game?.devices.map(({ name }) => name)).toEqual(['From before', 'Playtest PC']);
      // The stable build comes with the copy they paid for: its download ends the right to withdraw.
      expect(game?.builds.map(({ version, licenceId }) => [version, licenceId])).toEqual([
        ['1.1.0', entitlementId],
        ['1.0.0', entitlementId],
        ['1.3.0-beta.1', playtest],
      ]);
    });

    it('has the early builds of a proven seller who asked for them, and of nobody else', async () => {
      const { userId, creatorId } = await seedStreamer(db.sql, 'nova');
      const licenceId = await copy(userId, 'creator');
      const early = async () => {
        const [game] = await libraryOf(app, userId);
        return game?.builds.filter(({ channel }) => channel === 'early');
      };
      await db.sql`
        INSERT INTO dashboard_settings (creator_id, early_builds) VALUES (${creatorId}, true)
      `;
      expect(await early()).toEqual([]);
      await db.sql`
        INSERT INTO funnel_events (subject_id, event, occurred_at, source)
        VALUES (${creatorId}, ${PROVEN_SELLER_EVENT}, ${NOW}, 'clearing')
      `;
      expect(await early()).toMatchObject([{ version: '1.4.0-rc.1', licenceId }]);
      await db.sql`UPDATE dashboard_settings SET early_builds = false WHERE creator_id = ${creatorId}`;
      expect(await early()).toEqual([]);
    });

    it('says of a game that they paid for how it was lost, and when', async () => {
      for (const [status, state] of [
        ['disputed', 'on_hold'],
        ['refunded', 'refunded'],
        ['dispute_lost', 'dispute_lost'],
      ] as const) {
        const { buyerUserId } = await seedOrder(db.sql, { status, at: NOW });
        const [game] = await libraryOf(app, buyerUserId);
        expect(game, status).toMatchObject({ state, builds: [], order: { paidAt: NOW } });
        expect(game?.endedAt === null, status).toBe(state === 'on_hold');
      }
    });

    it('says of a copy that a founder stopped that we did, until the money is back', async () => {
      const { buyerUserId, entitlementId, orderId } = await seedOrder(db.sql);
      const orderIs = (status: string) =>
        db.sql`UPDATE orders SET status = ${status} WHERE id = ${orderId}`;
      await db.sql`
        UPDATE entitlements SET status = 'suspended', stopped = 'paused' WHERE id = ${entitlementId}
      `;
      for (const status of ['paid', 'disputed']) {
        await orderIs(status);
        const [game] = await libraryOf(app, buyerUserId);
        expect(game, status).toMatchObject({ state: 'paused', endedAt: null });
      }
      await db.sql`
        UPDATE entitlements SET status = 'revoked', stopped = 'ended', revoked_at = ${NOW}
        WHERE id = ${entitlementId}
      `;
      // Their money can still come back after that, on a day of its own.
      for (const [status, state, endedAt] of [
        ['paid', 'ended', NOW],
        ['disputed', 'ended', NOW],
        ['refunded', 'refunded', null],
        ['dispute_lost', 'dispute_lost', null],
      ] as const) {
        await orderIs(status);
        const [game] = await libraryOf(app, buyerUserId);
        expect(game, status).toMatchObject({ state, endedAt });
      }
    });

    it('forgets the loss once they have the game again, and a free copy that ended', async () => {
      const { buyerUserId } = await seedOrder(db.sql, { status: 'refunded', at: NOW });
      const cozy = { game: 'cozy' };
      await copy(buyerUserId, 'review', { ...cozy, status: 'revoked' });
      expect((await libraryOf(app, buyerUserId)).map(({ slug }) => slug)).toEqual(['horror']);
      await copy(buyerUserId, 'creator', cozy);
      // What is gone comes last.
      expect((await libraryOf(app, buyerUserId)).map(({ slug, state }) => [slug, state])).toEqual([
        ['cozy', 'ready'],
        ['horror', 'refunded'],
      ]);
      const again = await seedOrder(db.sql, { buyer: { userId: buyerUserId } });
      expect(await libraryOf(app, buyerUserId)).toMatchObject([
        { slug: 'horror', state: 'ready', order: { id: again.orderId } },
        { slug: 'cozy', state: 'ready', kind: 'creator', order: null },
      ]);
    });
  });
});
