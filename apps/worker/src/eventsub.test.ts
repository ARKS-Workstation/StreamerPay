import { randomUUID } from 'node:crypto';

import {
  confirmEventSub,
  createAlerter,
  forgetTwitchChannel,
  migrate,
  signInCreator,
  watchTwitchChannel,
  type Alerter,
  type Incident,
} from '@sp/db';
import { eventSubSettings, twitchHelix } from '@sp/integrations';
import {
  EVENTSUB_CALLBACK,
  EVENTSUB_FIXTURE_SECRET as SECRET,
  TwitchStandIn,
} from '@sp/integrations/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  handleAuthorizationRevoke,
  handleRevocation,
  reconcileEventSub,
  syncEventSub,
  type EventSubDeps,
} from './eventsub';

const START = new Date('2026-12-24T18:00:00Z');
const CLIENT_ID = 'clientid123456';

describe('keeping our EventSub subscriptions at Twitch (plan 10.1, 3.8)', () => {
  const db = useTestDatabase();
  let sql: postgres.Sql;
  let creatorId: string;
  let twitch: TwitchStandIn;
  let alerter: Alerter;
  let told: Incident[];
  let now: Date;
  let deps: EventSubDeps;

  const pass = (minutes: number) => {
    now = new Date(now.getTime() + minutes * 60_000);
  };

  beforeAll(async () => {
    await migrate(db.url);
    sql = postgres(db.url, {
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    const [creator] = await db.sql<{ id: string }[]>`
      WITH u AS (
        INSERT INTO users (email, email_normalized)
        VALUES ('mossyrook@example.test', 'mossyrook@example.test') RETURNING id
      )
      INSERT INTO creators (user_id, handle) SELECT id, 'mossyrook' FROM u RETURNING id
    `;
    creatorId = creator?.id ?? '';
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  beforeEach(async () => {
    await db.sql`DELETE FROM eventsub_subscriptions`;
    await db.sql`UPDATE alert_incidents SET notified_at = coalesce(notified_at, opened_at), cleared_at = greatest(opened_at, last_seen_at) WHERE cleared_at IS NULL`;
    twitch = new TwitchStandIn();
    told = [];
    now = START;
    const clock = () => now;
    alerter = createAlerter(
      sql,
      async (incident) => {
        told.push(incident);
      },
      { clock },
    );
    deps = {
      sql,
      helix: twitchHelix(twitch.settings),
      alerter,
      clientId: CLIENT_ID,
      callback: EVENTSUB_CALLBACK,
      secret: SECRET,
      clock,
    };
  });

  const want = async (type: string, twitchUserId: string | null = '141981764') => {
    const [row] = await sql<{ id: string }[]>`
      INSERT INTO eventsub_subscriptions (type, creator_id, twitch_user_id, waiting_since,
                                          next_attempt_at)
      VALUES (${type}, ${twitchUserId === null ? null : creatorId}, ${twitchUserId}, ${now}, ${now})
      RETURNING id
    `;
    return row?.id ?? '';
  };
  const rows = () => sql<
    {
      id: string;
      type: string;
      twitch_id: string | null;
      confirmed_at: Date | null;
      attempts: number;
      next_attempt_at: Date;
      last_error: string | null;
    }[]
  >`
    SELECT id, type, twitch_id, confirmed_at, attempts, next_attempt_at, last_error
    FROM eventsub_subscriptions ORDER BY type
  `;
  /** Twitch checks our callback for every subscription it has pending, and the api answers. */
  const confirmAll = async () => {
    for (const one of twitch.subscriptions.values()) {
      if (one.status !== 'webhook_callback_verification_pending') continue;
      one.status = 'enabled';
      await confirmEventSub(sql, {
        type: one.type,
        twitchUserId: one.condition.broadcaster_user_id ?? null,
        twitchId: one.id,
        settings: eventSubSettings(one.secret, one),
        now,
      });
    }
  };
  const openAlerts = async () => (await alerter.open(['eventsub_'])).map((one) => one.key).sort();

  it('makes what is wanted, each in its version, with our callback and secret, once', async () => {
    await want('stream.online');
    await want('stream.offline');
    await want('channel.update');
    await want('user.authorization.revoke', null);
    expect(await syncEventSub(deps)).toEqual({ made: 4, removed: 0, failed: 0 });

    const made = [...twitch.subscriptions.values()]
      .map(({ type, version, condition, callback, secret }) => ({
        type,
        version,
        condition,
        ours: callback === EVENTSUB_CALLBACK && secret === SECRET,
      }))
      .sort((a, b) => a.type.localeCompare(b.type));
    const channel = { broadcaster_user_id: '141981764' };
    expect(made).toEqual([
      { type: 'channel.update', version: '2', condition: channel, ours: true },
      { type: 'stream.offline', version: '1', condition: channel, ours: true },
      { type: 'stream.online', version: '1', condition: channel, ours: true },
      {
        type: 'user.authorization.revoke',
        version: '1',
        condition: { client_id: CLIENT_ID },
        ours: true,
      },
    ]);
    // Until Twitch has checked our callback, and once it has, there is nothing more to do.
    twitch.calls.length = 0;
    await syncEventSub(deps);
    await confirmAll();
    pass(24 * 60);
    expect(await syncEventSub(deps)).toEqual({ made: 0, removed: 0, failed: 0 });
    expect(twitch.calls).toEqual([]);
    expect(told).toEqual([]);
  });

  it('makes one again that Twitch never confirmed, and tells the founders after an hour', async () => {
    await want('stream.online');
    await syncEventSub(deps);
    const [first] = await rows();
    pass(9);
    await syncEventSub(deps);
    expect((await rows())[0]?.twitch_id).toBe(first?.twitch_id);
    pass(2);
    expect(await syncEventSub(deps)).toMatchObject({ made: 1 });
    const [second] = await rows();
    expect(second?.twitch_id).not.toBe(first?.twitch_id);
    // The one that never worked is gone from Twitch.
    expect([...twitch.subscriptions.keys()]).toEqual([second?.twitch_id]);
    expect(told).toEqual([]);

    pass(50);
    await syncEventSub(deps);
    expect(told.map((incident) => incident.key)).toEqual(['eventsub_missing']);
    expect(told[0]?.detail).toMatchObject({ subscriptions: 1, since: START.toISOString() });
    // Told once while it lasts, and over as soon as Twitch delivers.
    pass(1);
    await syncEventSub(deps);
    expect(told).toHaveLength(1);
    await confirmAll();
    await syncEventSub(deps);
    expect(await openAlerts()).toEqual([]);
  });

  it('deletes what nobody wants any more, there and then here', async () => {
    const id = await want('stream.online');
    await want('stream.offline');
    await syncEventSub(deps);
    await confirmAll();
    await sql`UPDATE eventsub_subscriptions SET wanted = false, next_attempt_at = ${now}`;
    // One was never made, and one is wanted again before the worker comes by.
    await want('channel.update');
    await sql`UPDATE eventsub_subscriptions SET wanted = false WHERE type = 'channel.update'`;
    await sql`UPDATE eventsub_subscriptions SET wanted = true WHERE type = 'stream.offline'`;
    twitch.fail(503, /^DELETE/, 2);
    expect(await syncEventSub(deps)).toMatchObject({ removed: 1, failed: 1 });
    expect((await rows()).map((row) => row.id)).toContain(id);
    // Tried again a minute later: gone at Twitch, then from the list.
    pass(1);
    expect(await syncEventSub(deps)).toEqual({ made: 0, removed: 1, failed: 0 });
    expect(twitch.ofType('stream.online')).toEqual([]);
    expect((await rows()).map((row) => row.type)).toEqual(['stream.offline']);
  });

  it('keeps one that is wanted again while it is being deleted', async () => {
    const id = await want('stream.online');
    await syncEventSub(deps);
    await confirmAll();
    await sql`UPDATE eventsub_subscriptions SET wanted = false, next_attempt_at = ${now}`;
    const helix = {
      ...deps.helix,
      // The streamer signs in again just as Twitch deletes the subscription.
      deleteSubscription: async (twitchId: string) => {
        const deleted = await deps.helix.deleteSubscription(twitchId);
        await sql`UPDATE eventsub_subscriptions SET wanted = true WHERE id = ${id}`;
        return deleted;
      },
    };
    await syncEventSub({ ...deps, helix });
    expect(await rows()).toMatchObject([{ id, twitch_id: null, confirmed_at: null }]);
    expect(await syncEventSub(deps)).toMatchObject({ made: 1 });
  });

  it('deletes at Twitch what it made for a row that is gone meanwhile', async () => {
    await want('stream.online');
    const helix = {
      ...deps.helix,
      createSubscription: async (
        subscription: Parameters<EventSubDeps['helix']['createSubscription']>[0],
      ) => {
        const made = await deps.helix.createSubscription(subscription);
        await sql`DELETE FROM eventsub_subscriptions`;
        return made;
      },
    };
    await syncEventSub({ ...deps, helix });
    expect(twitch.subscriptions.size).toBe(0);
  });

  it('replaces one Twitch already has: nobody knows which secret it was made with', async () => {
    const condition = { broadcaster_user_id: '141981764' };
    const lost = twitch.keep({ type: 'stream.online', condition });
    const unnamed = twitch.keep({ type: 'stream.offline', condition });
    twitch.namesExisting = false;
    await want('stream.online');
    await want('stream.offline');
    expect(await syncEventSub(deps)).toEqual({ made: 2, removed: 0, failed: 0 });
    expect(twitch.subscriptions.has(lost) || twitch.subscriptions.has(unnamed)).toBe(false);
    expect([...twitch.subscriptions.values()].every((one) => one.secret === SECRET)).toBe(true);
    // One look at the whole list served both.
    expect(twitch.calls.filter((call) => call.startsWith('GET'))).toHaveLength(1);
  });

  it('leaves another deployment’s subscription alone, and says what is wrong', async () => {
    const theirs = twitch.keep({
      type: 'stream.online',
      condition: { broadcaster_user_id: '141981764' },
      callback: 'https://staging.example/webhooks/twitch',
    });
    await want('stream.online');
    expect(await syncEventSub(deps)).toMatchObject({ made: 0, failed: 1 });
    expect([...twitch.subscriptions.keys()]).toEqual([theirs]);
    expect((await rows())[0]?.last_error).toMatch(/another deployment shares our app/);
  });

  it('makes every subscription again when the secret or the address has changed', async () => {
    await want('stream.online');
    await want('stream.offline');
    await syncEventSub(deps);
    await confirmAll();
    pass(60);
    const rotated = { ...deps, secret: `${SECRET}-rotated` };
    expect(await syncEventSub(rotated)).toEqual({ made: 2, removed: 0, failed: 0 });
    await confirmAll();
    expect([...twitch.subscriptions.values()].map((one) => one.secret)).toEqual([
      rotated.secret,
      rotated.secret,
    ]);
    pass(60);
    expect(await syncEventSub(rotated)).toEqual({ made: 0, removed: 0, failed: 0 });
    const moved = { ...rotated, callback: 'https://streamerpay.test/webhooks/twitch' };
    expect(await syncEventSub(moved)).toMatchObject({ made: 2 });
    expect(told).toEqual([]);
  });

  it('waits longer after each failure, and stops a run when everything fails', async () => {
    for (let n = 0; n < 12; n += 1) await want('stream.online', String(1000 + n));
    twitch.fail(500, /./, 1000);
    const result = await syncEventSub(deps);
    // Three in a row end the run; the five calls already on their way still come in.
    expect(result.made).toBe(0);
    expect(result.failed).toBeGreaterThanOrEqual(3);
    expect(result.failed).toBeLessThanOrEqual(7);

    await sql`DELETE FROM eventsub_subscriptions WHERE twitch_user_id <> '1000'`;
    await sql`UPDATE eventsub_subscriptions SET attempts = 0, next_attempt_at = ${now}`;
    const waits: number[] = [];
    for (let n = 0; n < 8; n += 1) {
      await syncEventSub(deps);
      const [row] = await rows();
      waits.push(((row?.next_attempt_at.getTime() ?? 0) - now.getTime()) / 60_000);
      now = row?.next_attempt_at ?? now;
    }
    expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60]);
    expect((await rows())[0]?.last_error).toContain('HTTP 500');
  });

  it('stops at Twitch’s limit and tells the founders until one goes through', async () => {
    twitch.maxTotal = 1;
    await want('stream.online', '1');
    await want('stream.online', '2');
    await want('stream.online', '3');
    const { made, failed } = await syncEventSub(deps);
    expect(made).toBe(1);
    expect(failed).toBeGreaterThanOrEqual(1);
    expect(told.map((incident) => incident.key)).toEqual(['eventsub_limit']);
    twitch.maxTotal = 10;
    pass(2);
    expect(await syncEventSub(deps)).toMatchObject({ made: 2 });
    expect(await openAlerts()).toEqual([]);
  });

  it('starts nothing new once its time is up or the worker stops', async () => {
    await want('stream.online');
    expect(await syncEventSub({ ...deps, budgetMs: 0 })).toMatchObject({ made: 0 });
    expect(await syncEventSub(deps, AbortSignal.abort())).toMatchObject({ made: 0 });
    expect(twitch.subscriptions.size).toBe(0);
  });

  describe('when Twitch revokes one', () => {
    const revoke = async (type: string, reason: string) => {
      const id = await want(type, type === 'user.authorization.revoke' ? null : '141981764');
      await syncEventSub(deps);
      await confirmAll();
      const twitchId = (await rows()).find((row) => row.id === id)?.twitch_id ?? '';
      twitch.subscriptions.delete(twitchId);
      const event = { type: 'revocation' as const, subscriptionId: twitchId, reason, at: now };
      return { id, twitchId, event, outcome: await handleRevocation(deps, event, now) };
    };

    it('tells the founders and makes it again, when it was our server that failed', async () => {
      const { id, twitchId, event } = await revoke(
        'stream.online',
        'notification_failures_exceeded',
      );
      expect(told.map(({ key, detail }) => [key, detail.next])).toEqual([
        ['eventsub_revoked:notification_failures_exceeded', 'It is being made again.'],
      ]);
      expect(await syncEventSub(deps)).toMatchObject({ made: 1 });
      const [again] = await rows();
      expect(again?.id).toBe(id);
      expect(again?.twitch_id).not.toBe(twitchId);
      // The same message a second time is about a subscription that is no longer ours.
      expect(await handleRevocation(deps, event, now)).toBe('no longer ours');
      expect((await rows())[0]?.twitch_id).toBe(again?.twitch_id);
      expect(told).toHaveLength(1);

      // The incident is over once everything delivers and an hour has been quiet.
      await confirmAll();
      await syncEventSub(deps);
      expect(await openAlerts()).toHaveLength(1);
      pass(61);
      await syncEventSub(deps);
      expect(await openAlerts()).toEqual([]);
    });

    it.each(['user_removed', 'authorization_revoked'])(
      'stops watching the channel after %s: that is for the streamer to give back',
      async (reason) => {
        await want('stream.offline');
        await sql`
          INSERT INTO live_status (creator_id, platform, is_live, since)
          VALUES (${creatorId}, 'twitch', true, ${now})
        `;
        await revoke('stream.online', reason);
        expect(told.map((incident) => incident.key)).toEqual([`eventsub_revoked:${reason}`]);
        expect(await sql`SELECT 1 FROM live_status`).toHaveLength(0);
        // The other one goes at Twitch too, and neither comes back.
        expect(await syncEventSub(deps)).toEqual({ made: 0, removed: 1, failed: 0 });
        expect(await rows()).toEqual([]);
        expect(twitch.subscriptions.size).toBe(0);
      },
    );

    it('keeps trying when Twitch no longer has the version, and says what to change', async () => {
      await revoke('channel.update', 'version_removed');
      expect(told[0]?.detail.next).toContain('EVENTSUB_VERSIONS');
      twitch.fail(400, /^POST/);
      expect(await syncEventSub(deps)).toMatchObject({ made: 0, failed: 1 });
      pass(1);
      expect(await syncEventSub(deps)).toMatchObject({ made: 1 });
    });

    it('always makes the application’s own again', async () => {
      await revoke('user.authorization.revoke', 'user_removed');
      expect(await syncEventSub(deps)).toMatchObject({ made: 1 });
    });

    it('is quiet about one nobody wanted any more', async () => {
      const id = await want('stream.online');
      await syncEventSub(deps);
      await sql`UPDATE eventsub_subscriptions SET wanted = false WHERE id = ${id}`;
      const twitchId = (await rows())[0]?.twitch_id ?? '';
      const event = {
        type: 'revocation' as const,
        subscriptionId: twitchId,
        reason: 'user_removed',
        at: now,
      };
      await handleRevocation(deps, event, now);
      expect(told).toEqual([]);
      expect(await rows()).toEqual([]);
      // A subscription Twitch names that we never had changes nothing.
      const unknown = { ...event, subscriptionId: randomUUID() };
      expect(await handleRevocation(deps, unknown, now)).toBe('no longer ours');
    });
  });

  describe('when a streamer signs up, and when they leave', () => {
    let n = 0;
    let streamer: { userId: string; creatorId: string };

    const signIn = async (at: Date) => {
      const { creatorId: id } = await signInCreator(sql, {
        provider: 'twitch',
        subject: streamer.userId,
        email: `streamer${n}@example.test`,
        scopes: ['user:read:email'],
        channel: {
          platform: 'twitch',
          platformChannelId: streamer.userId,
          displayName: `Streamer${n}`,
          name: `streamer${n}`,
        },
        lead: null,
        inviterId: null,
        signupsOpen: true,
        now: at,
      });
      streamer.creatorId = id;
    };
    const revoked = (at: Date) =>
      handleAuthorizationRevoke(
        deps,
        { type: 'user.authorization.revoke', userId: streamer.userId, at },
        now,
      );
    const kept = async () => {
      const [row] = await sql`
        SELECT (SELECT count(*)::int FROM live_status WHERE creator_id = c.id) AS live,
               (SELECT count(*)::int FROM streams WHERE creator_id = c.id) AS streams,
               (SELECT count(*)::int FROM eventsub_subscriptions
                WHERE creator_id = c.id AND wanted) AS wanted
        FROM creators c WHERE c.id = ${streamer.creatorId}
      `;
      return row;
    };
    const ALL = { live: 1, streams: 1, wanted: 3 };
    const NOTHING = { live: 0, streams: 0, wanted: 0 };

    beforeEach(async () => {
      n += 1;
      streamer = { userId: String(700_000 + n), creatorId: '' };
      await signIn(START);
      await sql`
        INSERT INTO live_status (creator_id, platform, is_live, since)
        VALUES (${streamer.creatorId}, 'twitch', true, ${START})
      `;
      await sql`
        INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id,
                             started_at, evidence)
        VALUES (${streamer.creatorId}, 'twitch', ${streamer.userId}, ${`stream-${n}`}, ${START},
                '{}')
      `;
    });

    it('subscribes to the three events of a new streamer’s channel within a minute', async () => {
      // The next run of the job finds what the sign-up put on the list.
      pass(1);
      expect(await syncEventSub(deps)).toEqual({ made: 3, removed: 0, failed: 0 });
      const condition = { broadcaster_user_id: streamer.userId };
      expect([...twitch.subscriptions.values()].map((one) => [one.type, one.condition])).toEqual(
        expect.arrayContaining([
          ['stream.online', condition],
          ['stream.offline', condition],
          ['channel.update', condition],
        ]),
      );
    });

    it('deletes a leaving streamer’s subscriptions and monitoring data', async () => {
      await want('user.authorization.revoke', null);
      await syncEventSub(deps);
      await confirmAll();
      pass(3 * 24 * 60);
      expect(await kept()).toEqual(ALL);
      expect(await revoked(now)).toBe('no longer watched');
      expect(await kept()).toEqual(NOTHING);
      expect(await syncEventSub(deps)).toEqual({ made: 0, removed: 3, failed: 0 });
      expect([...twitch.subscriptions.values()].map((one) => one.type)).toEqual([
        'user.authorization.revoke',
      ]);
      // The same event again, or one about somebody who was never ours.
      expect(await revoked(now)).toBe('was not watched');
      // They come back with their next sign-in, though the old event is delivered once more.
      const left = now;
      pass(60);
      await signIn(now);
      expect(await revoked(left)).toBe('signed in again since');
      expect(await syncEventSub(deps)).toMatchObject({ made: 3 });
    });

    it('does not take the end of our own sign-in token for a streamer leaving', async () => {
      // We revoke the token seconds after every sign-in; Twitch may tell us so.
      now = new Date(START.getTime() + 4_000);
      const echo = new Date(START.getTime() + 2_000);
      expect(await revoked(echo)).toEqual({ again: 596, why: 'sent just after a sign-in' });
      await syncEventSub(deps);
      await confirmAll();
      pass(10);
      // They still authorize us, so their subscriptions cost nothing.
      expect(await revoked(echo)).toBe('still authorized');
      expect(await kept()).toEqual(ALL);
      // With no subscription made yet there is nothing to tell by, and nothing is deleted.
      twitch.subscriptions.clear();
      expect(await revoked(echo)).toBe('still authorized');
      // Twitch counts them once their owner no longer authorizes us: they left within minutes.
      twitch.keep({
        type: 'stream.online',
        condition: { broadcaster_user_id: streamer.userId },
        cost: 1,
      });
      expect(await revoked(echo)).toBe('no longer watched');
      expect(await kept()).toEqual(NOTHING);
    });

    it('goes on watching somebody who signed in while Twitch’s list was on its way', async () => {
      await syncEventSub(deps);
      await confirmAll();
      for (const one of twitch.subscriptions.values()) one.cost = 1;
      // Somebody else’s, which costs nothing.
      await want('stream.online');
      await syncEventSub(deps);
      await confirmAll();
      pass(3 * 24 * 60);
      await signIn(new Date(now.getTime() - 60_000));
      expect(await reconcileEventSub(deps)).toMatchObject({ left: 0 });
      expect(await kept()).toEqual(ALL);
      pass(24 * 60);
      expect(await reconcileEventSub(deps)).toMatchObject({ left: 1 });
      expect(await kept()).toEqual(NOTHING);
    });

    it('leaves them live on another channel of theirs', async () => {
      const other = `${streamer.userId}9`;
      await sql.begin((tx) =>
        watchTwitchChannel(tx, { ...streamer, twitchUserId: other, now: START }),
      );
      pass(3 * 24 * 60);
      expect(await revoked(now)).toBe('no longer watched');
      // Which of the two it was, the next look at Twitch’s list says.
      expect(await kept()).toEqual({ live: 1, streams: 0, wanted: 3 });
      await sql.begin((tx) => forgetTwitchChannel(tx, { twitchUserId: other, now }));
      expect(await kept()).toEqual(NOTHING);
    });

    it('decides nothing while Twitch does not answer', async () => {
      pass(11);
      twitch.fail(503, /^GET/, 2);
      await expect(revoked(new Date(START.getTime() + 2_000))).rejects.toThrow('HTTP 503');
      expect(await kept()).toEqual(ALL);
    });
  });

  describe('comparing the list with Twitch’s, daily', () => {
    beforeEach(async () => {
      await want('stream.online');
      await want('stream.offline');
      await want('channel.update');
      await want('user.authorization.revoke', null);
      await syncEventSub(deps);
      await confirmAll();
      pass(24 * 60);
    });
    const at = (type: string) => {
      const [one] = twitch.ofType(type);
      if (!one) throw new Error(`Twitch has no ${type}`);
      return one;
    };

    it('changes nothing while both agree', async () => {
      const before = await rows();
      twitch.calls.length = 0;
      expect(await reconcileEventSub(deps)).toEqual({ missing: 0, strays: 0, left: 0 });
      expect(twitch.calls).toEqual(['GET eventsub/subscriptions']);
      expect(await rows()).toEqual(before);
    });

    it('makes again what Twitch lost, no longer delivers, or has in another version', async () => {
      twitch.subscriptions.delete(at('stream.online').id);
      twitch.subscriptions.delete(at('user.authorization.revoke').id);
      at('stream.offline').status = 'webhook_callback_verification_failed';
      at('channel.update').version = '1';
      expect(await reconcileEventSub(deps)).toEqual({ missing: 4, strays: 0, left: 0 });
      expect((await rows()).map((row) => row.last_error)).toEqual([
        'Twitch had it, but not working: made with other settings',
        'Twitch had it, but not working: webhook_callback_verification_failed',
        'Twitch no longer had it',
        'Twitch no longer had it',
      ]);
      expect(await syncEventSub(deps)).toEqual({ made: 4, removed: 0, failed: 0 });
      await confirmAll();
      expect(await reconcileEventSub(deps)).toEqual({ missing: 0, strays: 0, left: 0 });
      expect([...twitch.subscriptions.values()].map((one) => one.status)).toEqual(
        Array(4).fill('enabled'),
      );
      expect(at('channel.update').version).toBe('2');
      expect(told).toEqual([]);
    });

    it('deletes what is not on the list, and leaves another deployment’s alone', async () => {
      const condition = { broadcaster_user_id: '555000111' };
      const stray = twitch.keep({ type: 'stream.online', condition });
      const theirs = twitch.keep({
        type: 'stream.offline',
        condition,
        callback: 'https://staging.example/webhooks/twitch',
      });
      expect(await reconcileEventSub(deps)).toEqual({ missing: 0, strays: 1, left: 0 });
      expect(twitch.subscriptions.has(stray)).toBe(false);
      expect(twitch.subscriptions.has(theirs)).toBe(true);
    });

    it('leaves alone what is only just being made', async () => {
      // Made at Twitch, its ID not on our list yet.
      await want('stream.online', '142');
      const made = twitch.keep({
        type: 'stream.online',
        condition: { broadcaster_user_id: '142' },
        status: 'webhook_callback_verification_pending',
      });
      // Confirmed after Twitch gave its list.
      await want('stream.offline', '142');
      await confirmEventSub(sql, {
        type: 'stream.offline',
        twitchUserId: '142',
        twitchId: 'sub-new',
        settings: 'a'.repeat(16),
        now,
      });
      expect(await reconcileEventSub(deps)).toEqual({ missing: 0, strays: 0, left: 0 });
      expect(twitch.subscriptions.has(made)).toBe(true);
    });

    it('takes no list for an answer when Twitch gives none', async () => {
      const before = await rows();
      twitch.fail(503, /^GET/, 2);
      await expect(reconcileEventSub(deps)).rejects.toThrow('HTTP 503');
      expect(await rows()).toEqual(before);
    });

    it('watches nobody any longer who disconnected us without our hearing of it', async () => {
      // The message was lost. Twitch counts what their channel costs from then on.
      for (const type of ['stream.online', 'stream.offline', 'channel.update']) at(type).cost = 1;
      await want('stream.online', '770000');
      await syncEventSub(deps);
      await confirmAll();
      expect(await reconcileEventSub(deps)).toEqual({ missing: 0, strays: 0, left: 1 });
      expect(await syncEventSub(deps)).toEqual({ made: 0, removed: 3, failed: 0 });
      expect([...twitch.subscriptions.values()].map(({ type }) => type).sort()).toEqual([
        ...['stream.online', 'user.authorization.revoke'],
      ]);
      expect(told).toEqual([]);
    });

    it('forgets nobody when Twitch says it of many at once, or of all, and tells the founders', async () => {
      at('stream.online').cost = 1;
      expect(await reconcileEventSub(deps)).toEqual({ missing: 0, strays: 0, left: 0 });
      for (let n = 0; n < 6; n += 1) await want('stream.online', `77000${n}`);
      await syncEventSub(deps);
      await confirmAll();
      pass(24 * 60);
      const online = twitch.ofType('stream.online');
      for (const [n, one] of online.entries()) one.cost = n === 0 ? 0 : 1;
      expect(await reconcileEventSub(deps)).toEqual({ missing: 0, strays: 0, left: 0 });
      expect(told.map(({ key, detail }) => [key, detail.channels])).toEqual([
        ['eventsub_unauthorized', '1 of 1'],
      ]);
      const [first] = online;
      for (const one of twitch.ofType('stream.online')) one.cost = one === first ? 1 : 0;
      expect(await reconcileEventSub(deps)).toEqual({ missing: 0, strays: 0, left: 1 });
      expect(await openAlerts()).toEqual([]);
    });

    it('tells the founders when the subscriptions near Twitch’s limit', async () => {
      const own = at('user.authorization.revoke');
      own.cost = 8_000;
      await reconcileEventSub(deps);
      expect(told.map(({ key, detail }) => [key, detail.cost])).toEqual([
        ['eventsub_cost', '8000 of 10000'],
      ]);
      // The minute's job leaves it to the daily one.
      await syncEventSub(deps);
      expect(await openAlerts()).toEqual(['eventsub_cost']);
      own.cost = 0;
      await reconcileEventSub(deps);
      expect(await openAlerts()).toEqual([]);
    });
  });
});
