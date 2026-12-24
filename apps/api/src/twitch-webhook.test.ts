import { Writable } from 'node:stream';

import { migrate, pgBossPolicy, TWITCH_EVENT_JOB, TWITCH_EVENT_POLICY } from '@sp/db';
import { eventSubMessageKey, eventSubSettings } from '@sp/integrations';
import {
  EVENTSUB,
  EVENTSUB_CALLBACK,
  EVENTSUB_FIXTURE_SECRET as SECRET,
  FIXTURE_CHANNEL,
  signedEventSub,
  type SignedMessage,
} from '@sp/integrations/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { startJobQueue, type JobQueue } from './queue';
import { buildServer, type ApiServer } from './server';
import { twitchWebhook } from './twitch-webhook';

const NOW = new Date('2026-12-24T18:05:00.000Z');
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

describe('POST /webhooks/twitch (plan 3.3, 10.1)', () => {
  const db = useTestDatabase();
  let sql: postgres.Sql;
  let queue: JobQueue;
  let app: ApiServer;
  let creatorId: string;
  const lines: string[] = [];

  beforeAll(async () => {
    await migrate(db.url);
    // As the application role, as in production.
    sql = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    queue = await startJobQueue(
      db.url,
      [{ name: TWITCH_EVENT_JOB, policy: pgBossPolicy(TWITCH_EVENT_POLICY) }],
      { onError: () => undefined, pgOptions: '-c role=sp_app' },
    );
    app = buildServer({
      logStream: new Writable({
        write(chunk: Buffer, _encoding, done) {
          lines.push(chunk.toString());
          done();
        },
      }),
      webhooks: twitchWebhook({ sql, queue, secret: SECRET, clock: () => NOW }),
    });
    const [creator] = await db.sql<{ id: string }[]>`
      WITH u AS (
        INSERT INTO users (email, email_normalized)
        VALUES ('mossyrook@example.test', 'mossyrook@example.test') RETURNING id
      )
      INSERT INTO creators (user_id, handle) SELECT id, 'mossyrook' FROM u RETURNING id
    `;
    creatorId = creator?.id ?? '';
    await db.sql`
      INSERT INTO creator_codes (code, creator_id, is_primary)
      VALUES ('MOSSYROOK', ${creatorId}, true)
    `;
  }, DATABASE_HOOK_TIMEOUT_MS);

  beforeEach(async () => {
    lines.length = 0;
    await db.sql`DELETE FROM pgboss.job`;
    await db.sql`DELETE FROM provider_events`;
    await db.sql`DELETE FROM eventsub_subscriptions`;
    await db.sql`UPDATE creators SET status = 'active' WHERE id = ${creatorId}`;
    await db.sql`UPDATE games SET twitch_category_id = NULL, stream_names = '{}'`;
    // What sign-up puts on the list; the first is already made at Twitch.
    await db.sql`
      INSERT INTO eventsub_subscriptions (type, creator_id, twitch_user_id, twitch_id)
      VALUES ('stream.online', ${creatorId}, ${FIXTURE_CHANNEL.id}, 'sub-online'),
             ('stream.offline', ${creatorId}, ${FIXTURE_CHANNEL.id}, NULL),
             ('channel.update', ${creatorId}, ${FIXTURE_CHANNEL.id}, NULL),
             ('user.authorization.revoke', NULL, NULL, NULL)
    `;
  });

  afterAll(async () => {
    await app?.close();
    await queue?.stop();
    await sql?.end({ timeout: 5 });
  });

  const deliver = ({ headers, body }: SignedMessage) =>
    app.inject({ method: 'POST', url: '/webhooks/twitch', headers, payload: body });
  const send = (body: object, sentAt = NOW) => deliver(signedEventSub(body, sentAt));
  const events = () => db.sql<{ event_id: string; type: string; payload: object }[]>`
    SELECT event_id, type, payload FROM provider_events ORDER BY received_at, event_id
  `;
  const jobs = () => db.sql<{ name: string; data: object }[]>`SELECT name, data FROM pgboss.job`;
  const row = async (type: string) => {
    const [found] = await db.sql<
      { twitch_id: string | null; confirmed_at: Date | null; settings: string | null }[]
    >`
      SELECT twitch_id, confirmed_at, settings FROM eventsub_subscriptions WHERE type = ${type}
    `;
    return found;
  };
  const nothingKept = async () => {
    expect(await events()).toEqual([]);
    expect(await jobs()).toEqual([]);
  };

  it('answers the callback check with the raw challenge as plain text, and records it', async () => {
    const challenge = 'pogchamp-kappa-360noscope-vohiyo';
    const response = await send(
      EVENTSUB.challenge('stream.offline', { id: 'sub-offline', challenge }),
    );
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toMatch(/^text\/plain/);
    expect(response.headers['content-length']).toBe(String(challenge.length));
    expect(response.body).toBe(challenge);
    // Recorded once the answer has gone. The worker had not stored the subscription's ID yet.
    await expect
      .poll(async () => row('stream.offline'))
      .toEqual({
        twitch_id: 'sub-offline',
        confirmed_at: NOW,
        settings: eventSubSettings(SECRET, {
          type: 'stream.offline',
          version: '1',
          callback: EVENTSUB_CALLBACK,
        }),
      });
    // The application's own subscription is about no channel.
    await send({
      ...EVENTSUB.challenge('user.authorization.revoke', {
        id: 'sub-revoke',
        condition: { client_id: 'clientid123456' },
      }),
    });
    await expect
      .poll(async () => (await row('user.authorization.revoke'))?.twitch_id)
      .toBe('sub-revoke');
    await nothingKept();
  });

  it('answers the check even when the database cannot be reached', async () => {
    const unreachable = postgres('postgres://sp_app@127.0.0.1:1/none', { max: 1 });
    const alone = buildServer({
      logLevel: 'silent',
      webhooks: twitchWebhook({ sql: unreachable, queue, secret: SECRET, clock: () => NOW }),
    });
    const { headers, body } = signedEventSub(EVENTSUB.challenge('stream.online'), NOW);
    const response = await alone.inject({
      method: 'POST',
      url: '/webhooks/twitch',
      headers,
      payload: body,
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('pogchamp-kappa-360noscope-vohiyo');
    // An event is not lost, though: Twitch hears that it was not taken, and sends it again.
    const event = signedEventSub(EVENTSUB.streamOnline(), NOW);
    const refused = await alone.inject({
      method: 'POST',
      url: '/webhooks/twitch',
      headers: event.headers,
      payload: event.body,
    });
    expect(refused.statusCode).toBe(500);
    await alone.close();
    await unreachable.end({ timeout: 1 });
  });

  it('stores an event once with only the fields we act on, and queues its job with it', async () => {
    const message = signedEventSub(EVENTSUB.streamOnline(), later(-1));
    const response = await deliver(message);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ received: true, stored: true });
    // Twitch's base64 IDs do not fit our key as they are.
    const eventId = eventSubMessageKey(message.id);
    expect(eventId).toMatch(/^sha256:/);
    expect(await events()).toEqual([
      {
        event_id: eventId,
        type: 'stream.online',
        payload: {
          sent_at: '2026-12-24T18:04:00.000Z',
          broadcaster_user_id: FIXTURE_CHANNEL.id,
          type: 'live',
          started_at: '2026-12-24T18:04:21.123Z',
        },
      },
    ]);
    expect(await jobs()).toEqual([
      {
        name: TWITCH_EVENT_JOB,
        data: { requestId: response.headers['x-request-id'], payload: { eventId } },
      },
    ]);
    const [job] = await db.sql<{ retry_limit: number; retry_backoff: boolean }[]>`
      SELECT retry_limit, retry_backoff FROM pgboss.job
    `;
    expect(job).toEqual({ retry_limit: 10, retry_backoff: true });
  });

  it('stores and queues a repeated message once, two copies at the same moment included', async () => {
    const message = signedEventSub(EVENTSUB.streamOffline(), NOW);
    const answers = await Promise.all(Array.from({ length: 6 }, () => deliver(message)));
    expect(answers.map((answer) => answer.statusCode)).toEqual(Array(6).fill(200));
    expect(answers.filter((answer) => answer.json().stored === true)).toHaveLength(1);
    // And again later, as Twitch does when our answer was lost.
    expect((await deliver(message)).json()).toEqual({ received: true, stored: false });
    expect(await events()).toHaveLength(1);
    expect(await jobs()).toHaveLength(1);
  });

  it('refuses a bad signature and a message over ten minutes old, and keeps nothing of them', async () => {
    const good = signedEventSub(EVENTSUB.streamOnline(), NOW);
    const forged = [
      signedEventSub(EVENTSUB.streamOnline(), NOW, { secret: 'another-secret-another-secret-00' }),
      signedEventSub(EVENTSUB.challenge('stream.online'), NOW, { secret: 'guess' }),
      signedEventSub(EVENTSUB.streamOnline(), NOW, { signature: 'sha256=00' }),
      signedEventSub(EVENTSUB.streamOnline(), NOW, { signature: '' }),
      { ...good, body: good.body.replace(FIXTURE_CHANNEL.id, '999') },
      { ...good, headers: { ...good.headers, 'twitch-eventsub-message-id': 'another-id' } },
    ];
    for (const message of forged) {
      const response = await deliver(message);
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('invalid_signature');
      expect(response.body).not.toContain('pogchamp');
    }
    const bare = await app.inject({ method: 'POST', url: '/webhooks/twitch', payload: '{}' });
    expect(bare.statusCode).toBe(400);
    for (const sentAt of [later(-10.5), later(10.5)]) {
      const response = await send(EVENTSUB.streamOnline(), sentAt);
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('stale_message');
    }
    await nothingKept();
  });

  it('acknowledges and drops what we did not ask for', async () => {
    const dropped = [
      // A channel we do not watch.
      EVENTSUB.streamOnline({ userId: '555000111' }),
      // Someone who was never ours revokes the application.
      EVENTSUB.authorizationRevoke({ userId: '555000111' }),
      // A subscription that is not, or no longer, on our list.
      EVENTSUB.revocation('stream.online', 'user_removed', { id: 'sub-unknown' }),
      // A rerun, an event type we never subscribe to, and a body that is no message.
      EVENTSUB.streamOnline({ type: 'rerun' }),
      {
        subscription: { ...EVENTSUB.streamOnline().subscription, type: 'channel.follow' },
        event: { user_id: '1' },
      },
      { hello: 'twitch' },
    ];
    for (const body of dropped) {
      const response = await send(body);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ received: true, stored: false });
    }
    // The same channel once we no longer want to hear about it, or its creator closed the account.
    await db.sql`UPDATE eventsub_subscriptions SET wanted = false WHERE type = 'stream.online'`;
    expect((await send(EVENTSUB.streamOnline())).json()).toEqual({ received: true, stored: false });
    await db.sql`UPDATE eventsub_subscriptions SET wanted = true`;
    await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${creatorId}`;
    expect((await send(EVENTSUB.streamOnline())).json()).toEqual({ received: true, stored: false });
    await nothingKept();
  });

  it('stores a revocation of one of our subscriptions, for the worker to act on', async () => {
    const response = await send(
      EVENTSUB.revocation('stream.online', 'notification_failures_exceeded', { id: 'sub-online' }),
    );
    expect(response.json()).toEqual({ received: true, stored: true });
    expect(await events()).toMatchObject([
      {
        type: 'revocation',
        payload: {
          sent_at: NOW.toISOString(),
          subscription_id: 'sub-online',
          reason: 'notification_failures_exceeded',
        },
      },
    ]);
    expect(await jobs()).toHaveLength(1);
  });

  describe('AT-38: a change of title or category (10.1, 10.6)', () => {
    const ours = '900001';
    const kept = async () => {
      const found = await events();
      expect(found).toHaveLength(1);
      expect(await jobs()).toHaveLength(1);
      return found[0]?.payload;
    };

    beforeEach(async () => {
      await db.sql`
        UPDATE games SET twitch_category_id = ${ours}, stream_names = ARRAY['Night Shift']
        WHERE slug = 'horror'
      `;
    });

    it('is kept when it is to one of our games', async () => {
      expect((await send(EVENTSUB.channelUpdate())).json()).toEqual({
        received: true,
        stored: true,
      });
      expect(await kept()).toEqual({
        sent_at: NOW.toISOString(),
        broadcaster_user_id: FIXTURE_CHANNEL.id,
        title: 'Night one, lights off',
        category_id: ours,
      });
    });

    it.each(['code MOSSYROOK for 10% off', 'Night Shift later tonight'])(
      'is kept for the title "%s", without another game’s category',
      async (title) => {
        const update = { title, categoryId: '512953', categoryName: 'Elden Ring' };
        await send(EVENTSUB.channelUpdate(update));
        expect(await kept()).toMatchObject({ title, category_id: '' });
        expect(JSON.stringify([await events(), await jobs(), lines])).not.toMatch(/512953|Elden/);
      },
    );

    it('leaves nothing behind when it is to anything else: no row, no job, no word', async () => {
      const others = [
        { title: 'MossyRook plays Elden Ring', categoryId: '512953', categoryName: 'Elden Ring' },
        { title: 'code SOMEBODY', categoryId: '509658', categoryName: 'Just Chatting' },
        { title: '', categoryId: '', categoryName: '' },
        // A channel that is not ours, on our game.
        { userId: '555000111', title: 'Night Shift, blind', categoryId: ours },
      ];
      for (const update of others) {
        const response = await send(EVENTSUB.channelUpdate(update));
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ received: true, stored: false });
      }
      await nothingKept();
      expect(lines.join('')).toContain('channel.update');
      expect(lines.join('')).not.toMatch(/Elden|512953|Chatting|509658|SOMEBODY|Night|555000111/i);
    });
  });

  it('never stores, queues or logs a name, nor logs whose event it was', async () => {
    await send(EVENTSUB.streamOnline());
    await send(EVENTSUB.streamOffline());
    await send(EVENTSUB.channelUpdate());
    await send(EVENTSUB.authorizationRevoke());
    expect(await events()).toHaveLength(3);
    const everything = JSON.stringify([await events(), await jobs(), lines]);
    for (const word of ['Horror', 'Mature', FIXTURE_CHANNEL.login, FIXTURE_CHANNEL.name]) {
      expect(everything).not.toContain(word);
    }
    expect(lines.join('')).not.toContain(FIXTURE_CHANNEL.id);
    expect(lines.join('')).not.toContain(SECRET);
  });
});
