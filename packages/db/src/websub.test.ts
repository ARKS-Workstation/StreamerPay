import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { proveCheckedChannel, startChannelCheck } from './channel-checks';
import { MIGRATIONS_DIR } from './migrate';
import { asApp, seedCreator, useMigratedDatabase } from './test-helpers';
import {
  confirmWebSub,
  denyWebSub,
  dropEndedWebSubs,
  dueWebSubs,
  endWebSub,
  forgetYouTubeChannel,
  recordWebSubAsked,
  recordWebSubFailure,
  watchYouTubeChannel,
  webSubHealth,
} from './websub';

const NOW = new Date('2026-12-24T18:00:00Z');
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
const days = (n: number) => minutes(n * 24 * 60);

/** Ten days, as we ask of the hub. */
const LEASE = 10 * 86_400;
const OURS = 'a'.repeat(16);

describe('the list of WebSub subscriptions (plan 10.2, migration 0054)', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  let made = 0;

  beforeAll(() => {
    app = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });
  beforeEach(async () => {
    await db.sql`DELETE FROM websub_subscriptions`;
  });

  const newChannel = () => {
    made += 1;
    return `UC${String(7_300_000 + made).padStart(22, 'k')}`;
  };
  const watch = (creatorId: string, channelId: string, now = NOW) =>
    app.begin((tx) => watchYouTubeChannel(tx, { creatorId, channelId, now }));
  const forget = (channelId: string, now = NOW) =>
    app.begin((tx) => forgetYouTubeChannel(tx, { channelId, now }));
  interface Row {
    id: string;
    creator_id: string;
    callback_id: string;
    wanted: boolean;
    confirmed_at: Date | null;
    lease_until: Date | null;
    settings: string | null;
    waiting_since: Date;
    attempts: number;
    next_attempt_at: Date;
    last_error: string | null;
  }
  const read = async (channelId: string) => {
    const [row] = await db.sql<Row[]>`
      SELECT * FROM websub_subscriptions WHERE channel_id = ${channelId}
    `;
    return row;
  };
  /** A creator with one channel on the list. */
  const watched = async (handle: string) => {
    const { creatorId } = await seedCreator(db.sql, handle);
    const channelId = newChannel();
    await watch(creatorId, channelId);
    const row = await read(channelId);
    if (!row) throw new Error('not on the list');
    return { creatorId, channelId, id: row.id, callbackId: row.callback_id };
  };
  const due = async (now: Date, settings = OURS) =>
    (await dueWebSubs(app, { now, settings, limit: 100 })).map((row) => row.channelId);

  it('holds one subscription per channel, each with an address of its own', async () => {
    const one = await watched('list_one');
    const two = await watched('list_two');
    expect(one.callbackId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-/);
    expect(one.callbackId).not.toBe(two.callbackId);
    for (const refused of [
      db.sql`INSERT INTO websub_subscriptions (creator_id, channel_id)
             VALUES (${two.creatorId}, ${one.channelId})`,
      db.sql`INSERT INTO websub_subscriptions (creator_id, channel_id)
             VALUES (${two.creatorId}, 'mayaplays')`,
      db.sql`UPDATE websub_subscriptions SET confirmed_at = now() WHERE id = ${one.id}`,
      db.sql`UPDATE websub_subscriptions SET confirmed_at = now(), lease_until = now() - interval '1 s'
             WHERE id = ${one.id}`,
    ]) {
      await expect(refused).rejects.toThrow(/violates|duplicate/);
    }
  });

  it('lets the application work the list, and never move a subscription', async () => {
    const { id } = await watched('list_grants');
    for (const change of [`channel_id = '${newChannel()}'`, 'callback_id = gen_random_uuid()']) {
      await expect(
        asApp(db.sql, (tx) => tx.unsafe(`UPDATE websub_subscriptions SET ${change}`)),
      ).rejects.toThrow(/permission denied/);
    }
    await asApp(db.sql, async (tx) => {
      expect((await tx`DELETE FROM websub_subscriptions WHERE id = ${id}`).count).toBe(1);
    });
  });

  it('is due until the hub confirms it, and again when half of its lease is over', async () => {
    const { id, channelId, callbackId } = await watched('half_life');
    expect(await due(NOW)).toEqual([channelId]);
    await recordWebSubAsked(app, { id, settings: OURS, now: NOW, retryAt: minutes(10) });
    // The hub may take its time to call back; then it is asked again.
    expect(await due(minutes(9))).toEqual([]);
    expect(await due(minutes(10))).toEqual([channelId]);

    const lease = { callbackId, channelId, seconds: LEASE };
    expect(await confirmWebSub(app, { ...lease, now: minutes(1) })).toBe(true);
    const half = new Date(minutes(1).getTime() + (LEASE / 2) * 1000);
    expect(await read(channelId)).toMatchObject({
      confirmed_at: minutes(1),
      lease_until: new Date(minutes(1).getTime() + LEASE * 1000),
      next_attempt_at: half,
      attempts: 0,
    });
    expect(await due(new Date(half.getTime() - 1000))).toEqual([]);
    expect(await due(half)).toEqual([channelId]);

    // Renewed: the next is due half of the new lease later.
    await recordWebSubAsked(app, { id, settings: OURS, now: half, retryAt: minutes(8000) });
    expect(await confirmWebSub(app, { ...lease, now: half })).toBe(true);
    expect(await due(new Date(half.getTime() + (LEASE / 2) * 1000 - 1000))).toEqual([]);
    expect(await due(new Date(half.getTime() + (LEASE / 2) * 1000))).toEqual([channelId]);
  });

  it('knows that a request arrived when the hub calls back before its answer', async () => {
    const { id, channelId, callbackId } = await watched('early_call');
    await recordWebSubAsked(app, { id, settings: OURS, now: NOW, retryAt: minutes(10) });
    await confirmWebSub(app, { callbackId, channelId, seconds: LEASE, now: NOW });
    // The connection to the hub then timed out, for all the worker knows.
    await recordWebSubFailure(app, { id, error: 'timed out', retryAt: minutes(1) });
    expect(await read(channelId)).toMatchObject({ attempts: 0, last_error: null });
    expect(await due(minutes(1))).toEqual([]);
  });

  it('confirms only what we want, by both its address and its channel', async () => {
    const mine = await watched('confirm_mine');
    const other = await watched('confirm_other');
    const lease = { seconds: LEASE, now: NOW };
    const none = '3f0c7a52-6a0e-4d0c-9d1c-5b1f6a7e8c90';
    for (const wrong of [
      { callbackId: none, channelId: mine.channelId },
      { callbackId: mine.callbackId, channelId: other.channelId },
    ]) {
      expect(await confirmWebSub(app, { ...wrong, ...lease })).toBe(false);
    }
    await forget(mine.channelId);
    expect(await confirmWebSub(app, { ...mine, ...lease })).toBe(false);
    await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${other.creatorId}`;
    expect(await confirmWebSub(app, { ...other, ...lease })).toBe(false);
  });

  it('asks again at once for one made with another secret or address', async () => {
    const { id, channelId, callbackId } = await watched('new_settings');
    await recordWebSubAsked(app, { id, settings: OURS, now: NOW, retryAt: minutes(10) });
    await confirmWebSub(app, { callbackId, channelId, seconds: LEASE, now: NOW });
    const theirs = 'c'.repeat(16);
    expect(await due(minutes(5))).toEqual([]);
    expect(await due(minutes(5), theirs)).toEqual([channelId]);
    // Then as any other: it waits for the hub, and one that fails counts as late from now.
    await recordWebSubAsked(app, {
      id,
      settings: theirs,
      now: minutes(5),
      retryAt: minutes(15),
    });
    expect(await due(minutes(6), theirs)).toEqual([]);
    expect(await webSubHealth(app, minutes(4))).toMatchObject({ late: 0 });
    expect(await webSubHealth(app, minutes(6))).toMatchObject({ late: 1, lateSince: minutes(5) });
  });

  it('puts those that keep failing after new ones, and the ones to end last', async () => {
    const failing = await watched('order_failing');
    const ending = await watched('order_ending');
    const fresh = await watched('order_fresh');
    await confirmWebSub(app, { ...ending, seconds: LEASE, now: NOW });
    await forget(ending.channelId);
    await recordWebSubAsked(app, {
      id: failing.id,
      settings: OURS,
      now: NOW,
      retryAt: minutes(10),
    });
    await recordWebSubFailure(app, {
      id: failing.id,
      error: `${'x'.repeat(400)}`,
      retryAt: NOW,
    });
    expect(await due(minutes(1))).toEqual([fresh.channelId, ending.channelId, failing.channelId]);
    expect((await read(failing.channelId))?.last_error).toHaveLength(300);
  });

  it('asks again soon for a subscription the hub refuses or takes back', async () => {
    const { id, channelId, callbackId } = await watched('denied');
    const reason = 'the hub denied it: not allowed';
    const deny = (now: Date) => denyWebSub(app, { callbackId, channelId, reason, now });
    // While we wait for an answer, when to ask again is settled already.
    await recordWebSubAsked(app, { id, settings: OURS, now: NOW, retryAt: minutes(10) });
    expect(await deny(minutes(1))).toBe(true);
    expect(await read(channelId)).toMatchObject({
      last_error: reason,
      next_attempt_at: minutes(10),
    });
    // One that worked until now is asked for at once, and is no longer said to work.
    await confirmWebSub(app, { callbackId, channelId, seconds: LEASE, now: minutes(2) });
    expect(await deny(minutes(3))).toBe(true);
    expect(await read(channelId)).toMatchObject({
      confirmed_at: null,
      lease_until: null,
      waiting_since: minutes(3),
      next_attempt_at: minutes(3),
    });
    const elsewhere = { callbackId, channelId: newChannel(), reason, now: NOW };
    expect(await denyWebSub(app, elsewhere)).toBe(false);
  });

  it('lets the hub end only what we no longer want, and forgets it with that', async () => {
    const { channelId, callbackId } = await watched('ending');
    const ended = { callbackId, channelId };
    await confirmWebSub(app, { ...ended, seconds: LEASE, now: NOW });
    expect(await endWebSub(app, ended)).toBe(false);
    expect(await read(channelId)).toMatchObject({ wanted: true });
    await forget(channelId);
    expect(await endWebSub(app, ended)).toBe(true);
    expect(await read(channelId)).toBeUndefined();
    // The hub asks again when our answer was lost.
    expect(await endWebSub(app, ended)).toBe(true);
  });

  it('drops what nobody wants once the hub cannot be delivering it', async () => {
    const never = await watched('never_confirmed');
    const leased = await watched('still_leased');
    const wanted = await watched('still_wanted');
    await confirmWebSub(app, { ...leased, seconds: LEASE, now: NOW });
    await forget(never.channelId);
    await forget(leased.channelId);
    expect(await dropEndedWebSubs(app, days(9))).toBe(1);
    expect(await read(never.channelId)).toBeUndefined();
    expect(await read(leased.channelId)).toBeDefined();
    expect(await dropEndedWebSubs(app, days(10))).toBe(1);
    expect(await read(leased.channelId)).toBeUndefined();
    expect(await read(wanted.channelId)).toBeDefined();
  });

  it('says how many are late, since when, and when the first of them goes quiet', async () => {
    expect(await webSubHealth(app, NOW)).toEqual({
      late: 0,
      lateSince: null,
      leaseUntil: null,
      lastError: null,
    });
    const renewing = await watched('late_renewal');
    await confirmWebSub(app, { ...renewing, seconds: LEASE, now: days(-6) });
    const asked = { id: renewing.id, settings: OURS, now: NOW, retryAt: minutes(10) };
    await recordWebSubAsked(app, asked);
    await recordWebSubFailure(app, { ...asked, error: 'the hub answered 503' });
    const gone = await watched('late_unwanted');
    await forget(gone.channelId);
    // Due since half of its ten days were over, a day ago.
    expect(await webSubHealth(app, minutes(-60))).toEqual({
      late: 1,
      lateSince: days(-1),
      leaseUntil: days(4),
      lastError: 'the hub answered 503',
    });
    expect(await webSubHealth(app, days(-2))).toMatchObject({ late: 0 });
  });

  it('is joined by proving a channel, whatever becomes of the web app then', async () => {
    const { creatorId } = await seedCreator(db.sql, 'proving');
    const channel = {
      platformChannelId: newChannel(),
      name: 'mossyrook',
      displayName: 'MossyRook',
      avatarUrl: null,
    };
    const started = await startChannelCheck(app, { creatorId, channel, now: NOW });
    if (started.status !== 'open') throw new Error(started.status);
    expect(await read(channel.platformChannelId)).toBeUndefined();
    const checkId = started.check.id;
    await proveCheckedChannel(app, { creatorId, checkId, seen: channel, now: NOW });
    expect(await read(channel.platformChannelId)).toMatchObject({
      creator_id: creatorId,
      wanted: true,
      attempts: 0,
      waiting_since: NOW,
      next_attempt_at: NOW,
    });
  });

  it('is not left or joined twice, and never by a closed account', async () => {
    const { creatorId, channelId, callbackId } = await watched('twice');
    await confirmWebSub(app, { callbackId, channelId, seconds: LEASE, now: NOW });
    await watch(creatorId, channelId, minutes(60));
    expect(await read(channelId)).toMatchObject({ confirmed_at: NOW, attempts: 0 });
    const next = (await read(channelId))?.next_attempt_at;
    expect(next).toEqual(days(5));

    await db.sql`
      INSERT INTO live_status (creator_id, platform, is_live, since)
      VALUES (${creatorId}, 'twitch', true, ${NOW}), (${creatorId}, 'youtube', true, ${NOW})
    `;
    expect(await forget(channelId, minutes(61))).toBe(true);
    expect(await forget(channelId, minutes(62))).toBe(false);
    const status = await db.sql`SELECT platform FROM live_status WHERE creator_id = ${creatorId}`;
    expect([...status]).toEqual([{ platform: 'twitch' }]);
    expect(await due(minutes(61))).toEqual([channelId]);

    // Back before the hub has ended it, under a new account.
    const { creatorId: again } = await seedCreator(db.sql, 'twice_again');
    await watch(again, channelId, minutes(90));
    expect(await read(channelId)).toMatchObject({
      creator_id: again,
      callback_id: callbackId,
      wanted: true,
      waiting_since: minutes(90),
      next_attempt_at: minutes(90),
    });

    const { creatorId: closed } = await seedCreator(db.sql, 'closed_one');
    await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${closed}`;
    const theirs = newChannel();
    await watch(closed, theirs);
    expect(await read(theirs)).toBeUndefined();
    // Nor does an ID that is no channel's stop anything: a sign-up never fails here.
    await watch(again, 'not-a-channel');
    expect(await read('not-a-channel')).toBeUndefined();
  });

  it('takes in the channels proved before there was a list (0054)', async () => {
    const seed = async (handle: string, platform: string, channelId: string) => {
      const { creatorId } = await seedCreator(db.sql, handle);
      await db.sql`
        INSERT INTO channels (creator_id, platform, platform_channel_id, display_name,
                              verified_via, verified_at)
        VALUES (${creatorId}, ${platform}, ${channelId}, ${handle}, 'description_code', now())
      `;
      return creatorId;
    };
    const [proved, theirs] = [newChannel(), newChannel()];
    const creatorId = await seed('proved_before', 'youtube', proved);
    const closed = await seed('closed_before', 'youtube', theirs);
    await seed('on_twitch', 'twitch', '141981764');
    await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${closed}`;
    const migration = readFileSync(join(MIGRATIONS_DIR, '0054_websub_subscriptions.sql'), 'utf8');
    const backfill = migration.split('--> statement-breakpoint').at(-1) ?? '';
    expect(backfill).toMatch(/INSERT INTO websub_subscriptions/);
    await db.sql.unsafe(backfill);
    expect(await read(proved)).toMatchObject({ creator_id: creatorId, wanted: true, attempts: 0 });
    expect(await read(theirs)).toBeUndefined();
    const others = await db.sql`
      SELECT 1 FROM websub_subscriptions s JOIN channels ch ON ch.platform_channel_id = s.channel_id
      WHERE ch.platform = 'twitch'
    `;
    expect(others).toHaveLength(0);
  });
});
