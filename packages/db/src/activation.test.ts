import { createHash, randomUUID } from 'node:crypto';

import { MAX_ACTIVE_DEVICES } from '@sp/config';
import { DATABASE_HOOK_TIMEOUT_MS } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  approveActivation,
  consumeActivation,
  denyActivation,
  findActivation,
  pollActivation,
  pruneDeviceCodes,
  removeDevice,
  startActivation,
  type ActivationRequest,
  type PollResult,
} from './activation';
import { createRateLimiter } from './rate-limit';
import { seedPaidOrder, useMigratedDatabase } from './test-helpers';

describe('activating a game on a device (plan 8.2, 8.3, P11)', () => {
  const db = useMigratedDatabase();
  /** Two api processes: the application role, each with its own connections. */
  let sql: postgres.Sql;
  let other: postgres.Sql;
  const connect = () =>
    postgres(db.url, {
      prepare: false,
      max: 5,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  beforeAll(() => {
    [sql, other] = [connect(), connect()];
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => Promise.all([sql.end(), other.end()]));

  const limiter = () =>
    createRateLimiter(sql, (scope, value) =>
      createHash('sha256').update(`${scope}:${value}`).digest('hex'),
    );
  const seconds = (from: Date, count: number) => new Date(from.getTime() + count * 1000);

  async function person(): Promise<string> {
    const email = `${randomUUID()}@player.test`;
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    return user?.id ?? '';
  }
  async function licence(
    userId: string,
    { kind = 'review', game = 'horror', status = 'active' } = {},
  ): Promise<string> {
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO entitlements (user_id, game_id, kind, status, revoked_at)
      SELECT ${userId}, id, ${kind}, ${status}, ${status === 'revoked' ? new Date() : null}
      FROM games WHERE slug = ${game}
      RETURNING id
    `;
    return row?.id ?? '';
  }

  const start = (request: Partial<ActivationRequest> = {}, now = new Date(), draw?: () => string) =>
    sql.begin((tx) =>
      startActivation(
        tx,
        {
          game: 'horror',
          installId: randomUUID(),
          platform: 'windows',
          deviceName: 'Living room PC',
          ...request,
        },
        now,
        draw,
      ),
    );
  /** An activation that waits, with the ID the person approving would be given. */
  async function waiting(request: Partial<ActivationRequest> = {}, now = new Date()) {
    const installId = request.installId ?? randomUUID();
    const codes = await start({ ...request, installId }, now);
    if (!codes) throw new Error('not started');
    const [row] = await db.sql<{ id: string }[]>`
      SELECT id FROM device_codes WHERE user_code = ${codes.userCode} AND status = 'pending'
    `;
    return { ...codes, installId, id: row?.id ?? '' };
  }
  const poll = (
    code: { deviceCode: string; installId: string },
    now = new Date(),
    client = sql,
  ): Promise<PollResult> => client.begin((tx) => pollActivation(tx, code, now));
  const approve = (activationId: string, userId: string, client = sql, now = new Date()) =>
    approveActivation(client, { activationId, userId }, now);
  /** A device of this person, activated the usual way. */
  async function activate(userId: string, request: Partial<ActivationRequest> = {}) {
    const code = await waiting(request);
    expect(await approve(code.id, userId)).toEqual({ status: 'approved' });
    return code;
  }
  const activeDevices = (entitlementId: string) =>
    db.sql<{ install_id: string }[]>`
      SELECT install_id FROM devices
      WHERE entitlement_id = ${entitlementId} AND removed_at IS NULL
    `.then((rows) => rows.map((row) => row.install_id).sort());

  describe('starting', () => {
    it('gives two codes, and keeps no device code in the clear', async () => {
      const now = new Date();
      const installId = randomUUID().toUpperCase();
      const codes = await start({ installId, deviceName: 'PC\u202e\n of  Maya ' }, now);
      const [row] = await db.sql<Record<string, unknown>[]>`
        SELECT * FROM device_codes WHERE user_code = ${codes?.userCode ?? ''}
      `;
      expect(row).toMatchObject({
        status: 'pending',
        install_id: installId.toLowerCase(),
        platform: 'windows',
        device_name: 'PC of Maya',
        expires_at: seconds(now, 900),
        last_polled_at: null,
      });
      expect(JSON.stringify(row)).not.toContain(codes?.deviceCode.slice(26));
      expect(await start({ game: 'no-such-game' })).toBeNull();
    });

    it('draws another user code when one is already waiting', async () => {
      const drawing = (...codes: string[]) => {
        let at = 0;
        return () => codes[at++] ?? '';
      };
      expect(await start({}, new Date(), drawing('BBBBBBBB'))).toMatchObject({
        userCode: 'BBBBBBBB',
      });
      expect(await start({}, new Date(), drawing('BBBBBBBB', 'CCCCCCCC'))).toMatchObject({
        userCode: 'CCCCCCCC',
      });
      // At the same moment, before either is committed.
      const both = await Promise.all([
        start({}, new Date(), drawing('DDDDDDDD', 'FFFFFFFF')),
        start({}, new Date(), drawing('DDDDDDDD', 'FFFFFFFF')),
      ]);
      expect(both.map((codes) => codes?.userCode).sort()).toEqual(['DDDDDDDD', 'FFFFFFFF']);
      await expect(start({}, new Date(), () => 'BBBBBBBB')).rejects.toThrow(/no free user code/);
    });
  });

  describe('polling (RFC 8628)', () => {
    it('answers only the install that asked, with its own code', async () => {
      const code = await waiting();
      const stranger = await waiting();
      expect(await poll(code)).toEqual({ status: 'pending' });
      // Another secret behind the right ID, as if someone had read it in the database.
      const forged = code.deviceCode.slice(0, 26) + stranger.deviceCode.slice(26);
      for (const wrong of [
        { ...code, deviceCode: forged },
        { ...code, deviceCode: stranger.deviceCode },
        { ...code, deviceCode: code.deviceCode.replace('spd_', 'spr_') },
        { ...code, deviceCode: 'not-a-device-code' },
        { ...code, installId: randomUUID() },
      ]) {
        expect(await poll(wrong)).toEqual({ status: 'unknown' });
      }
      // None of these counted as a poll of this code.
      expect(await poll(code, seconds(new Date(), 5))).toEqual({ status: 'pending' });
      expect(
        await poll({ ...code, installId: code.installId.toUpperCase() }, seconds(new Date(), 60)),
      ).toEqual({ status: 'pending' });
    });

    it('gets slow_down when polled faster than the interval, counted from the last poll', async () => {
      const now = new Date();
      const code = await waiting({}, now);
      const slowDown = { status: 'slow_down', retryAfterSeconds: 10 };
      const polls: [number, object][] = [
        [0, { status: 'pending' }],
        [5, { status: 'pending' }],
        [7, slowDown],
        [10, slowDown],
        [20, { status: 'pending' }],
        // Sent 5 seconds apart, and moved closer on the way.
        [24.2, { status: 'pending' }],
        [28.1, slowDown],
      ];
      for (const [at, answer] of polls) {
        expect({ at, ...(await poll(code, seconds(now, at))) }).toEqual({ at, ...answer });
      }
    });

    it('counts the polls of one code across api processes', async () => {
      const now = new Date();
      const code = await waiting({}, now);
      for (let round = 0; round < 5; round += 1) {
        const at = seconds(now, round * 5);
        const answers = await Promise.all([
          poll(code, at, sql),
          poll(code, at, other),
          poll(code, at, sql),
          poll(code, at, other),
        ]);
        expect(answers.map((answer) => answer.status).sort()).toEqual([
          'pending',
          'slow_down',
          'slow_down',
          'slow_down',
        ]);
      }
    });

    it('hears that the code expired or was turned down', async () => {
      const now = new Date();
      const late = await waiting({}, now);
      expect(await poll(late, seconds(now, 899))).toEqual({ status: 'pending' });
      expect(await poll(late, seconds(now, 900))).toEqual({ status: 'expired' });
      const denied = await waiting();
      expect(
        await denyActivation(sql, { activationId: denied.id, userId: await person() }),
      ).toEqual({ status: 'denied' });
      expect(await poll(denied)).toEqual({ status: 'denied' });
    });

    it('answers an approval at once, however soon the poll comes, and once', async () => {
      const userId = await person();
      const entitlementId = await licence(userId);
      const code = await waiting();
      expect(await poll(code)).toEqual({ status: 'pending' });
      expect(await approve(code.id, userId)).toEqual({ status: 'approved' });
      const exchange = (client: postgres.Sql) =>
        client.begin(async (tx) => {
          const answer = await pollActivation(tx, code);
          if (answer.status === 'approved') await consumeActivation(tx, answer.activation.id);
          return answer;
        });
      const answers = await Promise.all([
        exchange(sql),
        exchange(other),
        exchange(sql),
        exchange(other),
      ]);
      const approved = answers.filter((answer) => answer.status === 'approved');
      expect(approved).toEqual([
        {
          status: 'approved',
          activation: {
            id: code.id,
            gameId: expect.any(String) as string,
            installId: code.installId,
            entitlementId,
          },
        },
      ]);
      expect(answers.filter((answer) => answer.status === 'unknown')).toHaveLength(3);
      await expect(sql.begin((tx) => consumeActivation(tx, code.id))).rejects.toThrow(
        /only an approved activation/,
      );
    });

    it('still gives an approval of the last second, for five minutes', async () => {
      const userId = await person();
      await licence(userId);
      const now = new Date();
      const code = await waiting({}, now);
      expect(await approve(code.id, userId, sql, seconds(now, 899))).toEqual({
        status: 'approved',
      });
      expect(await poll(code, seconds(now, 901))).toMatchObject({ status: 'approved' });
      expect(await poll(code, seconds(now, 899 + 299))).toMatchObject({ status: 'approved' });
      expect(await poll(code, seconds(now, 899 + 300))).toEqual({ status: 'expired' });
    });
  });

  describe('finding the code a person typed (plan 3.10)', () => {
    const find = (typed: string, userId: string, now = new Date(), ip: string | null = null) =>
      findActivation(sql, limiter(), { typed, userId, ip: ip ?? newIp() }, now);
    let addresses = 0;
    const newIp = () => {
      addresses += 1;
      return `198.51.${Math.floor(addresses / 250)}.${(addresses % 250) + 1}`;
    };

    it('shows what is asking: the game, the platform and the device', async () => {
      const userId = await person();
      const now = new Date();
      const code = await waiting({ game: 'cozy', platform: 'macos', deviceName: 'Studio' }, now);
      const [game] = await db.sql<{ title: string }[]>`SELECT title FROM games WHERE slug = 'cozy'`;
      const typed = `${code.userCode.slice(0, 4)}-${code.userCode.slice(4)}`.toLowerCase();
      expect(await find(typed, userId)).toEqual({
        status: 'found',
        activation: {
          id: code.id,
          game: { slug: 'cozy', title: game?.title },
          platform: 'macos',
          deviceName: 'Studio',
          expiresAt: seconds(now, 900),
        },
      });
    });

    it('says when a code is wrong, too late, or already decided', async () => {
      const [userId, stranger] = [await person(), await person()];
      await licence(userId);
      expect(await find('ZZZZ-ZZZZ', userId)).toEqual({ status: 'not_found' });
      expect(await find('not a code', userId)).toEqual({ status: 'not_found' });
      const now = new Date();
      const late = await waiting({}, now);
      expect(await find(late.userCode, userId, seconds(now, 900))).toEqual({ status: 'expired' });
      const mine = await activate(userId);
      expect(await find(mine.userCode, userId)).toEqual({ status: 'approved' });
      expect(await find(mine.userCode, stranger)).toEqual({ status: 'expired' });
      const denied = await waiting();
      await denyActivation(sql, { activationId: denied.id, userId });
      expect(await find(denied.userCode, userId)).toEqual({ status: 'expired' });
    });

    it('finds the one that waits when the same letters were used before', async () => {
      const userId = await person();
      await licence(userId);
      const draw = () => 'KKKKKKKK';
      await start({ deviceName: 'First' }, new Date(), draw);
      const first = await find('KKKK-KKKK', userId);
      if (first.status !== 'found') throw new Error(first.status);
      await approve(first.activation.id, userId);
      await start({ deviceName: 'Second' }, new Date(), draw);
      expect(await find('KKKK-KKKK', userId)).toMatchObject({
        status: 'found',
        activation: { deviceName: 'Second' },
      });
    });

    it('stops guesses, by account and by address, right or wrong', async () => {
      const [guesser, code] = [await person(), await waiting()];
      // One moment, so the 15-minute window cannot turn halfway.
      const now = new Date();
      for (let i = 0; i < 20; i += 1) {
        expect(await find('ZZZZ-ZZZZ', guesser, now)).toEqual({ status: 'not_found' });
      }
      // The 21st is the right one, and learns nothing.
      expect(await find(code.userCode, guesser, now)).toMatchObject({ status: 'rate_limited' });
      // The same from one address, with a new account for every guess.
      const ip = '203.0.113.77';
      for (let i = 0; i < 20; i += 1) {
        expect(await find('ZZZZ-ZZZZ', await person(), now, ip)).toEqual({ status: 'not_found' });
      }
      const limited = await find(code.userCode, await person(), now, ip);
      expect(limited).toMatchObject({ status: 'rate_limited' });
      expect(await find(code.userCode, await person(), now)).toMatchObject({ status: 'found' });
    });
  });

  describe('approving', () => {
    it('gives the install a place under the licence, and the same answer to a second click', async () => {
      const userId = await person();
      const entitlementId = await licence(userId);
      const code = await activate(userId, { platform: 'macos', deviceName: 'Studio' });
      expect(await approve(code.id, userId)).toEqual({ status: 'approved' });
      const rows = await db.sql`
        SELECT install_id, user_id, platform, device_name, entitlement_id, removed_at FROM devices
        WHERE user_id = ${userId}
      `;
      expect([...rows]).toEqual([
        {
          install_id: code.installId,
          user_id: userId,
          platform: 'macos',
          device_name: 'Studio',
          entitlement_id: entitlementId,
          removed_at: null,
        },
      ]);
      // Decided is decided: nobody else can approve or turn it down after that.
      const stranger = await person();
      await licence(stranger);
      expect(await approve(code.id, stranger)).toEqual({ status: 'expired' });
      expect(await denyActivation(sql, { activationId: code.id, userId: stranger })).toEqual({
        status: 'expired',
      });
      expect(await poll(code)).toMatchObject({ status: 'approved' });
    });

    it('takes one decision when two people decide at the same moment', async () => {
      const [one, two] = [await person(), await person()];
      const licences = [await licence(one), await licence(two)];
      for (let round = 0; round < 6; round += 1) {
        const both = await waiting();
        const approvals = await Promise.all([approve(both.id, one), approve(both.id, two, other)]);
        expect(approvals.map((result) => result.status).sort()).toEqual(['approved', 'expired']);
        const mixed = await waiting();
        const [approval, denial] = await Promise.all([
          approve(mixed.id, one),
          denyActivation(other, { activationId: mixed.id, userId: two }),
        ]);
        expect([approval.status, denial.status]).toEqual(
          approval.status === 'approved' ? ['approved', 'expired'] : ['expired', 'denied'],
        );
        await db.sql`UPDATE devices SET removed_at = now() WHERE entitlement_id IN ${db.sql(licences)}`;
      }
    });

    it('refuses what does not wait for it', async () => {
      const userId = await person();
      const entitlementId = await licence(userId);
      for (const id of [randomUUID(), 'not-an-id', '']) {
        expect(await approve(id, userId)).toEqual({ status: 'not_found' });
        expect(await denyActivation(sql, { activationId: id, userId })).toEqual({
          status: 'not_found',
        });
      }
      const now = new Date();
      const late = await waiting({}, now);
      expect(await approve(late.id, userId, sql, seconds(now, 900))).toEqual({ status: 'expired' });
      const denied = await waiting();
      await denyActivation(sql, { activationId: denied.id, userId });
      expect(await approve(denied.id, userId)).toEqual({ status: 'expired' });
      expect(await activeDevices(entitlementId)).toEqual([]);
    });

    it('needs a copy of that game that still counts', async () => {
      const userId = await person();
      const code = await waiting({ game: 'horror' });
      expect(await approve(code.id, userId)).toEqual({ status: 'no_licence' });
      await licence(userId, { game: 'cozy' });
      await licence(userId, { status: 'revoked' });
      expect(await approve(code.id, userId)).toEqual({ status: 'no_licence' });
      const suspended = await licence(userId, { status: 'suspended' });
      expect(await approve(code.id, userId)).toEqual({ status: 'licence_suspended' });
      // The code still waits, and works once the copy counts again.
      await db.sql`UPDATE entitlements SET status = 'active' WHERE id = ${suspended}`;
      expect(await approve(code.id, userId)).toEqual({ status: 'approved' });
    });

    it("picks a playtest copy first, then a creator's, then a bought one, then a review copy", async () => {
      const f = await seedPaidOrder(db.sql, 'activation_kinds', { referred: false });
      const [buyer] = await db.sql<{ id: string }[]>`
        SELECT buyer_user_id AS id FROM orders WHERE id = ${f.orderId}
      `;
      const userId = buyer?.id ?? '';
      // Playtest copies are for full-tier creators with a verified channel (0072).
      const [creator] = await db.sql<{ id: string }[]>`
        INSERT INTO creators (user_id, handle, tier) VALUES (${userId}, 'activation_kinds', 'full')
        RETURNING id
      `;
      await db.sql`
        INSERT INTO channels (creator_id, platform, platform_channel_id, verified_via)
        VALUES (${creator?.id ?? ''}, 'twitch', 'activation-kinds', 'oauth')
      `;
      const approvedUnder = async () => {
        const code = await activate(userId);
        const [row] = await db.sql<{ kind: string }[]>`
          SELECT e.kind FROM device_codes c JOIN entitlements e ON e.id = c.entitlement_id
          WHERE c.id = ${code.id}
        `;
        return row?.kind;
      };
      await licence(userId, { kind: 'review' });
      expect(await approvedUnder()).toBe('review');
      await db.sql`
        INSERT INTO entitlements (user_id, game_id, kind, order_id)
        SELECT buyer_user_id, game_id, 'purchase', id FROM orders WHERE id = ${f.orderId}
      `;
      expect(await approvedUnder()).toBe('purchase');
      await licence(userId, { kind: 'creator' });
      expect(await approvedUnder()).toBe('creator');
      const playtest = await licence(userId, { kind: 'playtest' });
      expect(await approvedUnder()).toBe('playtest');
      // When the playtest is over, their own copy is what they play.
      await db.sql`
        UPDATE entitlements SET status = 'revoked', revoked_at = now() WHERE id = ${playtest}
      `;
      expect(await approvedUnder()).toBe('creator');
    });
  });

  describe('the device limit (P11)', () => {
    it('refuses a fourth device and names the three, until one is removed', async () => {
      const userId = await person();
      const entitlementId = await licence(userId);
      const names = ['Desk', 'Laptop', 'Living room'];
      const installs: string[] = [];
      for (const deviceName of names) {
        installs.push((await activate(userId, { deviceName })).installId);
      }
      const fourth = await waiting({ deviceName: 'Attic' });
      const refused = await approve(fourth.id, userId);
      if (refused.status !== 'device_limit') throw new Error(refused.status);
      expect(refused.limit).toBe(3);
      expect(refused.devices.map((device) => device.name).sort()).toEqual(names);
      expect(await activeDevices(entitlementId)).toEqual([...installs].sort());
      expect(await poll(fourth)).toEqual({ status: 'pending' });

      const laptop = refused.devices.find((device) => device.name === 'Laptop')?.id ?? '';
      // Only their own devices, and once.
      expect(await removeDevice(sql, { deviceId: laptop, userId: await person() })).toBe(false);
      expect(await removeDevice(sql, { deviceId: 'nonsense', userId })).toBe(false);
      expect(await removeDevice(sql, { deviceId: laptop, userId })).toBe(true);
      expect(await removeDevice(sql, { deviceId: laptop, userId })).toBe(false);
      expect(await approve(fourth.id, userId)).toEqual({ status: 'approved' });
      expect(await activeDevices(entitlementId)).toHaveLength(3);
      // The removed one needs a place again, like any other.
      const back = await waiting({ installId: installs[1] ?? '' });
      expect(await approve(back.id, userId)).toMatchObject({ status: 'device_limit' });
    });

    it('lets an active device activate again when all places are taken', async () => {
      const userId = await person();
      const entitlementId = await licence(userId);
      const devices = [await activate(userId), await activate(userId), await activate(userId)];
      const [first] = devices;
      await activate(userId, { installId: first?.installId ?? '', deviceName: 'Renamed' });
      expect(await activeDevices(entitlementId)).toHaveLength(3);
      const [row] = await db.sql<{ device_name: string }[]>`
        SELECT device_name FROM devices WHERE install_id = ${first?.installId ?? ''}
      `;
      expect(row?.device_name).toBe('Renamed');
    });

    it('gives the last place to one of two approvals at the same moment', async () => {
      for (let round = 0; round < 8; round += 1) {
        const userId = await person();
        const entitlementId = await licence(userId);
        await activate(userId);
        await activate(userId);
        const codes = [await waiting(), await waiting(), await waiting()];
        const results = await Promise.all(
          codes.map((code, i) => approve(code.id, userId, i % 2 === 0 ? sql : other)),
        );
        expect(results.map((result) => result.status).sort()).toEqual([
          'approved',
          'device_limit',
          'device_limit',
        ]);
        expect(await activeDevices(entitlementId)).toHaveLength(3);
      }
    });

    it('moves an install that someone else activates, and frees its old place', async () => {
      const [one, two] = [await person(), await person()];
      const [first, second] = [await licence(one), await licence(two)];
      const { installId } = await activate(one);
      await db.sql`
        UPDATE devices SET first_seen = now() - interval '1 year' WHERE install_id = ${installId}
      `;
      await activate(two, { installId });
      expect(await activeDevices(first)).toEqual([]);
      expect(await activeDevices(second)).toEqual([installId]);
      const [device] = await db.sql<{ user_id: string; first_seen: Date }[]>`
        SELECT user_id, first_seen FROM devices WHERE install_id = ${installId}
      `;
      expect(device?.user_id).toBe(two);
      expect(device?.first_seen.getTime()).toBeGreaterThan(Date.now() - 60_000);
      // Both at once: it ends up under one of them.
      const codes = [await waiting({ installId }), await waiting({ installId })];
      const results = await Promise.all([
        approve(codes[0]?.id ?? '', one, sql),
        approve(codes[1]?.id ?? '', two, other),
      ]);
      expect(results).toEqual([{ status: 'approved' }, { status: 'approved' }]);
      const [a, b] = [await activeDevices(first), await activeDevices(second)];
      expect([...a, ...b]).toEqual([installId]);
    });

    it('is kept by the database too, whoever adds a device', async () => {
      const userId = await person();
      const entitlementId = await licence(userId);
      const [game] = await db.sql<{ id: string }[]>`SELECT id FROM games WHERE slug = 'horror'`;
      const add = (tx: postgres.Sql | postgres.TransactionSql, owner = userId) => tx`
        INSERT INTO devices (install_id, user_id, game_id, platform, entitlement_id, device_name)
        VALUES (${randomUUID()}, ${owner}, ${game?.id ?? ''}, 'windows', ${entitlementId}, 'PC')
      `;
      const added = await Promise.allSettled(Array.from({ length: 8 }, () => add(sql)));
      expect(added.filter((result) => result.status === 'fulfilled')).toHaveLength(
        MAX_ACTIVE_DEVICES,
      );
      await expect(add(sql)).rejects.toMatchObject({ constraint_name: 'devices_limit' });
      // The last place, asked for while another transaction is still taking it.
      const [leaving] = await activeDevices(entitlementId);
      await db.sql`UPDATE devices SET removed_at = now() WHERE install_id = ${leaving ?? ''}`;
      let second: Promise<unknown> = Promise.resolve();
      let settled = false;
      await sql.begin(async (tx) => {
        await add(tx);
        second = add(other)
          .then(
            () => 'added',
            (error: { constraint_name?: string }) => error.constraint_name,
          )
          .finally(() => (settled = true));
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(settled).toBe(false);
      });
      expect(await second).toBe('devices_limit');

      await db.sql`UPDATE devices SET removed_at = now() WHERE entitlement_id = ${entitlementId}`;
      // Removed devices cannot all come back beside a new one.
      await add(sql);
      await expect(
        sql`UPDATE devices SET removed_at = NULL WHERE entitlement_id = ${entitlementId}`,
      ).rejects.toMatchObject({ constraint_name: 'devices_limit' });
      await expect(add(sql, await person())).rejects.toThrow(/belongs to the player and the game/);
      await expect(sql.begin('isolation level repeatable read', (tx) => add(tx))).rejects.toThrow(
        /under READ COMMITTED/,
      );
    });
  });

  it('keeps the licence of an approval, and deletes codes a day after they expire', async () => {
    const userId = await person();
    const [first, second] = [await licence(userId), await licence(userId, { kind: 'creator' })];
    const code = await activate(userId);
    const [row] = await db.sql<{ entitlement_id: string }[]>`
      SELECT entitlement_id FROM device_codes WHERE id = ${code.id}
    `;
    const wrong = row?.entitlement_id === first ? second : first;
    await expect(
      sql`UPDATE device_codes SET entitlement_id = ${wrong} WHERE id = ${code.id}`,
    ).rejects.toThrow(/keeps what it was issued for and who approved it/);
    await expect(
      sql`UPDATE device_codes SET approved_by = ${userId}, approved_at = now(), status = 'approved'
          WHERE id = ${(await waiting()).id}`,
    ).rejects.toMatchObject({ constraint_name: 'device_codes_licence' });

    const now = new Date();
    const old = await waiting({}, seconds(now, -(86_400 + 901)));
    const recent = await waiting({}, seconds(now, -(86_400 + 899)));
    expect(await pruneDeviceCodes(sql, now)).toBe(1);
    const left = await db.sql<{ id: string }[]>`
      SELECT id FROM device_codes WHERE id IN (${old.id}, ${recent.id})
    `;
    expect(left.map((kept) => kept.id)).toEqual([recent.id]);
  });
});
