import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  confirmEventSub,
  dueEventSubs,
  eventSubGone,
  forgetTwitchChannel,
  recordEventSubMade,
  watchTwitchChannel,
} from './eventsub';
import { MIGRATIONS_DIR } from './migrate';
import { finishEvent, pendingEvent, pruneEvents, storeProviderEvent } from './provider-events';
import { asApp, seedCreator, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2026-12-24T18:00:00Z');
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);

describe('the list of EventSub subscriptions (plan 10.1, migration 0050)', () => {
  const db = useMigratedDatabase();

  const add = async (type: string, handle: string, twitchUserId: string): Promise<string> => {
    const { creatorId } = await seedCreator(db.sql, handle);
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO eventsub_subscriptions (type, creator_id, twitch_user_id, waiting_since,
                                          next_attempt_at)
      VALUES (${type}, ${creatorId}, ${twitchUserId}, ${minutes(-90)}, ${minutes(-90)})
      RETURNING id
    `;
    return row?.id ?? '';
  };
  const read = async (id: string) => {
    const [row] = await db.sql`
      SELECT twitch_id, confirmed_at, settings, attempts, waiting_since, next_attempt_at
      FROM eventsub_subscriptions WHERE id = ${id}
    `;
    return row;
  };
  const isDue = async (id: string, now: Date, settings = ['a'.repeat(16)]) =>
    (await dueEventSubs(db.sql, { now, settings, limit: 100 })).some((row) => row.id === id);

  it('holds one row per channel and type, and one for the application itself', async () => {
    const { creatorId } = await seedCreator(db.sql, 'list_rules');
    await db.sql`
      INSERT INTO eventsub_subscriptions (type, creator_id, twitch_user_id)
      VALUES ('stream.online', ${creatorId}, '100')
    `;
    // The application's own comes with the migration (0051).
    const own = await db.sql`
      SELECT wanted, twitch_id FROM eventsub_subscriptions WHERE type = 'user.authorization.revoke'
    `;
    expect([...own]).toEqual([{ wanted: true, twitch_id: null }]);
    for (const refused of [
      db.sql`INSERT INTO eventsub_subscriptions (type, creator_id, twitch_user_id)
             VALUES ('stream.online', ${creatorId}, '100')`,
      db.sql`INSERT INTO eventsub_subscriptions (type) VALUES ('user.authorization.revoke')`,
      // A channel's subscription without its channel, or the application's own with one.
      db.sql`INSERT INTO eventsub_subscriptions (type) VALUES ('stream.offline')`,
      db.sql`INSERT INTO eventsub_subscriptions (type, creator_id)
             VALUES ('stream.offline', ${creatorId})`,
      db.sql`INSERT INTO eventsub_subscriptions (type, creator_id, twitch_user_id)
             VALUES ('user.authorization.revoke', ${creatorId}, '100')`,
      db.sql`INSERT INTO eventsub_subscriptions (type, creator_id, twitch_user_id)
             VALUES ('channel.follow', ${creatorId}, '100')`,
      db.sql`INSERT INTO eventsub_subscriptions (type, creator_id, twitch_user_id)
             VALUES ('stream.offline', ${creatorId}, 'mossyrook')`,
      db.sql`UPDATE eventsub_subscriptions SET confirmed_at = now() WHERE twitch_user_id = '100'`,
    ]) {
      await expect(refused).rejects.toThrow(/violates|duplicate/);
    }
  });

  it('lets the application work the list, and never move a row to another channel', async () => {
    const id = await add('stream.online', 'list_grants', '101');
    await asApp(db.sql, async (tx) => {
      await tx`
        UPDATE eventsub_subscriptions SET wanted = false, twitch_id = 'x', confirmed_at = now(),
          settings = ${'b'.repeat(16)}, waiting_since = now(), attempts = 1,
          next_attempt_at = now(), last_error = 'x' WHERE id = ${id}
      `;
      expect((await tx`DELETE FROM eventsub_subscriptions WHERE id = ${id}`).count).toBe(1);
    });
    for (const [change, refusal] of [
      ["twitch_user_id = '102'", /permission denied/],
      ["type = 'stream.offline'", /permission denied/],
      // A channel moves to its streamer's new account (0101), and always has one.
      ['creator_id = NULL', /violates check constraint/],
    ] as const) {
      await expect(
        asApp(db.sql, (tx) => tx.unsafe(`UPDATE eventsub_subscriptions SET ${change}`)),
      ).rejects.toThrow(refusal);
    }
  });

  it('records a subscription and its check in either order', async () => {
    const settings = 'a'.repeat(16);
    const made = { twitchId: 'sub-1', settings, confirmBy: minutes(10) };
    const first = await add('stream.online', 'order_one', '110');
    expect(await isDue(first, NOW)).toBe(true);
    expect(await recordEventSubMade(db.sql, { id: first, ...made })).toBe(true);
    // Not due while Twitch still has time to check our callback; then it is.
    expect(await isDue(first, minutes(9))).toBe(false);
    expect(await isDue(first, minutes(11))).toBe(true);
    const confirmation = { type: 'stream.online', twitchId: 'sub-1', settings, now: minutes(1) };
    expect(await confirmEventSub(db.sql, { ...confirmation, twitchUserId: '110' })).toBe(true);
    expect(await isDue(first, minutes(60))).toBe(false);

    // The check came before the worker had recorded what it made.
    const second = await add('stream.online', 'order_two', '111');
    const early = { ...confirmation, twitchId: 'sub-2', twitchUserId: '111' };
    expect(await confirmEventSub(db.sql, early)).toBe(true);
    await recordEventSubMade(db.sql, { id: second, ...made, twitchId: 'sub-2' });
    expect(await read(second)).toMatchObject({ confirmed_at: minutes(1), attempts: 0 });
    // A newer one in its place starts over.
    await recordEventSubMade(db.sql, { id: second, ...made, twitchId: 'sub-3' });
    expect(await read(second)).toMatchObject({ confirmed_at: null, attempts: 1 });

    // Made with another secret, version or callback than ours: due again, confirmed or not, and
    // after those that have not failed yet.
    const other = { now: minutes(60), settings: ['c'.repeat(16)], limit: 100 };
    const due = (await dueEventSubs(db.sql, other)).map((row) => row.id);
    expect(due.indexOf(first)).toBeGreaterThanOrEqual(0);
    expect(due.indexOf(first)).toBeLessThan(due.indexOf(second));
    // Neither order brings back a row that is gone.
    const gone = '01900000-0000-7000-8000-000000000000';
    expect(await recordEventSubMade(db.sql, { id: gone, ...made, twitchId: 'sub-4' })).toBe(false);
    expect(await confirmEventSub(db.sql, { ...confirmation, twitchUserId: '999' })).toBe(false);
  });

  it('forgets a subscription Twitch no longer has, and the row with it when nobody wants it', async () => {
    const id = await add('stream.offline', 'gone_one', '120');
    const settings = 'a'.repeat(16);
    const at = { type: 'stream.offline', twitchUserId: '120', twitchId: 'sub-9', settings };
    await confirmEventSub(db.sql, { ...at, now: minutes(-60) });
    // Word of another subscription than the one we have changes nothing.
    await eventSubGone(db.sql, { id, twitchId: 'sub-8', now: NOW });
    expect(await read(id)).toMatchObject({ twitch_id: 'sub-9' });
    // It worked until now, so it has been waiting since now, not since it was first wanted.
    await eventSubGone(db.sql, { id, twitchId: 'sub-9', now: NOW });
    expect(await read(id)).toEqual({
      twitch_id: null,
      confirmed_at: null,
      settings: null,
      attempts: 0,
      waiting_since: NOW,
      next_attempt_at: NOW,
    });
    await db.sql`UPDATE eventsub_subscriptions SET wanted = false WHERE id = ${id}`;
    await eventSubGone(db.sql, { id, twitchId: null, now: NOW });
    expect(await read(id)).toBeUndefined();
  });
});

describe('watching and forgetting a channel (plan 10.1, 10.6)', () => {
  const db = useMigratedDatabase();
  const TYPES = ['channel.update', 'stream.offline', 'stream.online'];

  const seedChannel = async (handle: string, twitchUserId: string) => {
    const { creatorId } = await seedCreator(db.sql, handle);
    await db.sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, verified_via,
                            verified_at)
      VALUES (${creatorId}, 'twitch', ${twitchUserId}, ${handle}, 'oauth', now())
    `;
    return creatorId;
  };
  const watched = async (twitchUserId: string) => {
    const rows = await db.sql<{ type: string }[]>`
      SELECT type FROM eventsub_subscriptions WHERE twitch_user_id = ${twitchUserId} AND wanted
      ORDER BY type
    `;
    return rows.map((row) => row.type);
  };
  const asTheApp = <T>(body: (tx: Parameters<typeof watchTwitchChannel>[0]) => Promise<T>) =>
    db.sql.begin(async (tx) => {
      await tx`SET LOCAL ROLE sp_app`;
      return body(tx);
    });
  const watch = (creatorId: string, twitchUserId: string, now = NOW) =>
    asTheApp((tx) => watchTwitchChannel(tx, { creatorId, twitchUserId, now }));
  const forget = (twitchUserId: string, now = NOW) =>
    asTheApp((tx) => forgetTwitchChannel(tx, { twitchUserId, now }));

  it('puts the three types on the list once, and never a closed account’s', async () => {
    const creatorId = await seedChannel('watch_once', '201');
    await watch(creatorId, '201');
    const settings = 'a'.repeat(16);
    const confirmed = { type: 'stream.online', twitchUserId: '201', twitchId: 'sub-201', settings };
    await confirmEventSub(db.sql, { ...confirmed, now: NOW });
    // Another sign-in leaves a working subscription as it is.
    await watch(creatorId, '201', minutes(60));
    expect(await watched('201')).toEqual(TYPES);
    const [kept] = await db.sql`
      SELECT twitch_id, confirmed_at, waiting_since FROM eventsub_subscriptions
      WHERE twitch_user_id = '201' AND type = 'stream.online'
    `;
    expect(kept).toEqual({ twitch_id: 'sub-201', confirmed_at: NOW, waiting_since: NOW });

    const closed = await seedChannel('watch_closed', '202');
    await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${closed}`;
    await watch(closed, '202');
    expect(await watched('202')).toEqual([]);
  });

  it('deletes what watching it stored, and nothing else', async () => {
    const leaving = await seedChannel('leaving', '210');
    const staying = await seedChannel('staying', '211');
    for (const [creatorId, id] of [
      [leaving, '210'],
      [staying, '211'],
    ] as const) {
      await watch(creatorId, id);
      await db.sql`
        INSERT INTO live_status (creator_id, platform, is_live, since)
        VALUES (${creatorId}, 'twitch', true, ${NOW}), (${creatorId}, 'youtube', false, ${NOW})
      `;
      await db.sql`
        INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id,
                             started_at, evidence)
        VALUES (${creatorId}, 'twitch', ${id}, ${`stream-${id}`}, ${NOW}, '{}')
      `;
    }
    expect(await forget('210', minutes(1))).toBe(true);
    expect(await watched('210')).toEqual([]);
    const left = async (creatorId: string) => {
      const [row] = await db.sql`
        SELECT (SELECT array_agg(platform ORDER BY platform) FROM live_status
                WHERE creator_id = c.id) AS live,
               (SELECT count(*)::int FROM streams WHERE creator_id = c.id) AS streams,
               (SELECT count(*)::int FROM channels WHERE creator_id = c.id) AS channels
        FROM creators c WHERE c.id = ${creatorId}
      `;
      return row;
    };
    expect(await left(leaving)).toEqual({ live: ['youtube'], streams: 0, channels: 1 });
    expect(await left(staying)).toEqual({ live: ['twitch', 'youtube'], streams: 1, channels: 1 });
    expect(await watched('211')).toEqual(TYPES);
    // The worker finds the three to delete at Twitch; word of it a second time changes nothing.
    const due = await dueEventSubs(db.sql, { now: minutes(1), settings: [], limit: 100 });
    expect(due.filter((row) => row.twitchUserId === '210' && !row.wanted)).toHaveLength(3);
    expect(await forget('210')).toBe(false);

    // A later sign-in starts again, with the time it waits counted from then.
    await watch(leaving, '210', minutes(90));
    expect(await watched('210')).toEqual(TYPES);
    const [again] = await db.sql`
      SELECT DISTINCT waiting_since, next_attempt_at, attempts FROM eventsub_subscriptions
      WHERE twitch_user_id = '210'
    `;
    expect(again).toEqual({
      waiting_since: minutes(90),
      next_attempt_at: minutes(90),
      attempts: 0,
    });
  });

  it('takes in the channels proved before there was a list (0051)', async () => {
    const before = await seedChannel('proved_before', '220');
    const closed = await seedChannel('closed_before', '221');
    await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${closed}`;
    await db.sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, verified_via,
                            verified_at)
      VALUES (${before}, 'youtube', 'UC0123456789abcdefghijkl', 'x', 'description_code', now())
    `;
    const migration = readFileSync(
      join(MIGRATIONS_DIR, '0051_twitch_channels_watched.sql'),
      'utf8',
    );
    await db.sql`DELETE FROM eventsub_subscriptions`;
    await db.sql.unsafe(migration);
    expect(await watched('220')).toEqual(TYPES);
    expect(await watched('221')).toEqual([]);
    const [row] = await db.sql`
      SELECT count(*) FILTER (WHERE twitch_user_id = '220' AND creator_id = ${before})::int AS mine,
             count(*) FILTER (WHERE creator_id IS NULL)::int AS own
      FROM eventsub_subscriptions
    `;
    expect(row).toEqual({ mine: 3, own: 1 });
  });
});

describe('stored Twitch events (plan 3.3, 10.6)', () => {
  const db = useMigratedDatabase();
  const store = (eventId: string, now = NOW) =>
    storeProviderEvent(db.sql, {
      provider: 'twitch',
      eventId,
      type: 'stream.online',
      payload: { broadcaster_user_id: '141981764' },
      now,
    });

  it('forgets what an event said once it is handled, and still knows the message', async () => {
    await store('msg-1');
    expect(await pendingEvent(db.sql, 'twitch', 'msg-1')).toEqual({
      type: 'stream.online',
      payload: { broadcaster_user_id: '141981764' },
      receivedAt: NOW,
    });
    expect(await pendingEvent(db.sql, 'youtube', 'msg-1')).toBeNull();
    await db.sql.begin(async (tx) => {
      await tx`SET LOCAL ROLE sp_app`;
      await finishEvent(tx, 'youtube', 'msg-1', minutes(1));
      expect(await pendingEvent(tx, 'twitch', 'msg-1')).not.toBeNull();
      await finishEvent(tx, 'twitch', 'msg-1', minutes(1));
    });
    expect(await pendingEvent(db.sql, 'twitch', 'msg-1')).toBeNull();
    // Handled a second time, it stays as it was.
    await finishEvent(db.sql, 'twitch', 'msg-1', minutes(2));
    const [row] = await db.sql`
      SELECT payload, processed_at FROM provider_events WHERE event_id = 'msg-1'
    `;
    expect(row).toEqual({ payload: {}, processed_at: minutes(1) });
    expect(await store('msg-1')).toBe(false);
    expect(await pendingEvent(db.sql, 'twitch', 'msg-none')).toBeNull();
  });

  it('is only ever emptied, never rewritten, and never before it is handled', async () => {
    await store('msg-2');
    const cases = [
      `UPDATE provider_events SET payload = '{}' WHERE event_id = 'msg-2'`,
      `UPDATE provider_events SET payload = '{"broadcaster_user_id": "1"}' WHERE event_id = 'msg-2'`,
      `UPDATE provider_events SET payload = '{"x": 1}', processed_at = now() WHERE event_id = 'msg-2'`,
    ];
    for (const change of cases) {
      await expect(asApp(db.sql, (tx) => tx.unsafe(change))).rejects.toThrow(/only ever emptied/);
    }
    await expect(
      asApp(db.sql, (tx) => tx`UPDATE provider_events SET type = 'x' WHERE event_id = 'msg-2'`),
    ).rejects.toThrow(/permission denied/);
  });

  it('keeps Twitch’s for a day, YouTube’s for three, handled or not, and others for longer', async () => {
    await store('msg-old', minutes(-25 * 60));
    await finishEvent(db.sql, 'twitch', 'msg-old', minutes(-25 * 60));
    await store('msg-stuck', minutes(-25 * 60));
    await store('msg-new', minutes(-23 * 60));
    const other = (provider: 'resend' | 'youtube', eventId: string, hours: number) =>
      storeProviderEvent(db.sql, {
        ...{ provider, eventId, type: 'another', payload: {} },
        now: minutes(-hours * 60),
      });
    await other('resend', 'msg-mail', 73);
    await other('youtube', 'msg-notice', 71);
    await other('youtube', 'msg-notice-old', 73);
    const prune = (provider: 'twitch' | 'youtube') =>
      db.sql.begin(async (tx) => {
        await tx`SET LOCAL ROLE sp_app`;
        return pruneEvents(tx, provider, NOW);
      });
    expect(await prune('twitch')).toEqual({ deleted: 2, unhandled: 1 });
    expect(await prune('youtube')).toEqual({ deleted: 1, unhandled: 1 });
    const left = await db.sql<{ event_id: string }[]>`
      SELECT event_id FROM provider_events
      WHERE event_id IN ('msg-old', 'msg-stuck', 'msg-new') OR provider <> 'twitch'
      ORDER BY event_id
    `;
    expect(left.map((row) => row.event_id)).toEqual(['msg-mail', 'msg-new', 'msg-notice']);
  });
});
