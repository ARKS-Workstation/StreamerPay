import { Writable } from 'node:stream';

import {
  forgetYouTubeChannel,
  migrate,
  pgBossPolicy,
  watchYouTubeChannel,
  YOUTUBE_NOTICE_JOB,
  YOUTUBE_NOTICE_POLICY,
} from '@sp/db';
import {
  FIXTURE_YOUTUBE_CHANNEL as CHANNEL,
  signedNotice,
  WEBSUB_FIXTURE_SECRET as SECRET,
  webSubCall,
  YOUTUBE_NOTICE,
  type SignedNotice,
} from '@sp/integrations/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { startJobQueue, type JobQueue } from './queue';
import { buildServer, type ApiServer } from './server';
import { youTubeWebhook } from './youtube-webhook';

const NOW = new Date('2026-12-24T18:05:00.000Z');
const days = (n: number) => new Date(NOW.getTime() + n * 86_400_000);

describe('/webhooks/youtube (plan 3.3, 10.2)', () => {
  const db = useTestDatabase();
  let sql: postgres.Sql;
  let queue: JobQueue;
  let app: ApiServer;
  let creatorId: string;
  let callbackId: string;
  let now: Date;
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
      [{ name: YOUTUBE_NOTICE_JOB, policy: pgBossPolicy(YOUTUBE_NOTICE_POLICY) }],
      { onError: () => undefined, pgOptions: '-c role=sp_app' },
    );
    app = buildServer({
      logStream: new Writable({
        write(chunk: Buffer, _encoding, done) {
          lines.push(chunk.toString());
          done();
        },
      }),
      webhooks: youTubeWebhook({ sql, queue, secret: SECRET, clock: () => now }),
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

  beforeEach(async () => {
    now = NOW;
    lines.length = 0;
    await db.sql`DELETE FROM live_status`;
    await db.sql`DELETE FROM websub_subscriptions`;
    await db.sql`DELETE FROM provider_events`;
    await db.sql`DELETE FROM pgboss.job`;
    await sql.begin((tx) =>
      watchYouTubeChannel(tx, { creatorId, channelId: CHANNEL.id, now: NOW }),
    );
    callbackId = (await row())?.callback_id ?? '';
  });

  afterAll(async () => {
    await app?.close();
    await queue?.stop();
    await sql?.end({ timeout: 5 });
  });

  const row = async () => {
    const [found] = await db.sql<
      {
        callback_id: string;
        confirmed_at: Date | null;
        lease_until: Date | null;
        next_attempt_at: Date;
        last_error: string | null;
      }[]
    >`
      SELECT callback_id, confirmed_at, lease_until, next_attempt_at, last_error
      FROM websub_subscriptions
    `;
    return found;
  };
  const call = (query: string, id = callbackId) =>
    app.inject({ method: 'GET', url: `/webhooks/youtube/${id}?${query}` });
  const post = ({ headers, body }: SignedNotice, id = callbackId) =>
    app.inject({ method: 'POST', url: `/webhooks/youtube/${id}`, headers, payload: body });
  const forget = () =>
    sql.begin((tx) => forgetYouTubeChannel(tx, { channelId: CHANNEL.id, now: NOW }));

  it('answers the hub’s check with its bare challenge, and writes the lease down', async () => {
    const challenge = '9081726354 <b>1</b>';
    const response = await call(webSubCall('subscribe', { challenge, leaseSeconds: 432_000 }));
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe(challenge);
    expect(response.headers['content-type']).toMatch(/^text\/plain/);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    // Five days: due again when half of them are over.
    expect(await row()).toMatchObject({
      confirmed_at: NOW,
      lease_until: days(5),
      next_attempt_at: days(2.5),
    });
    // The hub asks twice when our answer was late.
    expect((await call(webSubCall('subscribe'))).statusCode).toBe(200);
  });

  it('refuses a check of anything we did not ask for', async () => {
    const other = 'UCs0me0nesE1sesChanne1_b';
    const none = '3f0c7a52-6a0e-4d0c-9d1c-5b1f6a7e8c90';
    const refused = [
      await call(webSubCall('subscribe'), none),
      await call(webSubCall('subscribe'), 'not-an-id'),
      await call(webSubCall('subscribe', { channelId: other })),
      await call(webSubCall('publish')),
      await call(''),
      // We still want it, so whoever asks the hub to end it is not us.
      await call(webSubCall('unsubscribe')),
    ];
    for (const response of refused) {
      expect(response.statusCode).toBe(404);
      expect(response.json().error.code).toBe('not_found');
      expect(response.body).not.toContain('10438021895320498121');
    }
    expect(await row()).toMatchObject({ confirmed_at: null, lease_until: null });
  });

  it('lets a subscription end once we no longer want it', async () => {
    await call(webSubCall('subscribe'));
    await forget();
    expect((await call(webSubCall('subscribe'))).statusCode).toBe(404);
    const response = await call(webSubCall('unsubscribe', { challenge: '777' }));
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('777');
    expect(await row()).toBeUndefined();
    // Asked again, as after a lost answer.
    expect((await call(webSubCall('unsubscribe', { challenge: '778' }))).body).toBe('778');
  });

  it('writes down that the hub denies one, to be asked for again', async () => {
    await call(webSubCall('subscribe'));
    const response = await call(webSubCall('denied', { reason: 'no such topic' }));
    expect(response.statusCode).toBe(200);
    expect(await row()).toMatchObject({
      confirmed_at: null,
      next_attempt_at: NOW,
      last_error: 'the hub denied it: no such topic',
    });
    await call(webSubCall('denied', { reason: '' }));
    expect((await row())?.last_error).toBe('the hub denied it');
    const none = '3f0c7a52-6a0e-4d0c-9d1c-5b1f6a7e8c90';
    expect((await call(webSubCall('denied'), none)).statusCode).toBe(200);
  });

  const events = () => db.sql<{ event_id: string; type: string; payload: object }[]>`
    SELECT event_id, type, payload FROM provider_events WHERE provider = 'youtube'
    ORDER BY received_at, event_id
  `;
  const jobs = () => db.sql<{ data: { requestId: string; payload: object } }[]>`
    SELECT data FROM pgboss.job WHERE name = ${YOUTUBE_NOTICE_JOB}
  `;

  it('stores which videos a notice names, and nothing it says of them, and queues its job', async () => {
    const video = { id: 'k3Vq9ZtLw2M', title: 'Ünderground — “night” & <day>' };
    const response = await post(signedNotice(YOUTUBE_NOTICE.changed(video, { id: 'an0therV1de' })));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ received: true, stored: true });
    const [event, ...more] = await events();
    expect(more).toEqual([]);
    expect(event).toEqual({
      event_id: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
      type: 'notice',
      payload: {
        channelId: CHANNEL.id,
        videos: [
          { videoId: 'k3Vq9ZtLw2M', gone: false },
          { videoId: 'an0therV1de', gone: false },
        ],
      },
    });
    const queued = await jobs();
    expect(queued.map(({ data }) => data)).toEqual([
      { requestId: response.headers['x-request-id'], payload: { eventId: event?.event_id } },
    ]);

    await post(signedNotice(YOUTUBE_NOTICE.deleted(video)));
    expect((await events()).map(({ payload }) => payload)).toContainEqual({
      channelId: CHANNEL.id,
      videos: [{ videoId: 'k3Vq9ZtLw2M', gone: true }],
    });
  });

  it('stores and queues a notice once, however often and however close together it comes', async () => {
    const notice = signedNotice(YOUTUBE_NOTICE.changed({ id: 'k3Vq9ZtLw2M' }));
    const answers = await Promise.all(Array.from({ length: 6 }, () => post(notice)));
    answers.push(await post(notice));
    expect(answers.map((answer) => answer.statusCode)).toEqual(Array(7).fill(200));
    expect(answers.filter((answer) => answer.json().stored)).toHaveLength(1);
    expect(await events()).toHaveLength(1);
    expect(await jobs()).toHaveLength(1);
    // An edit a minute later is another notice.
    const later = { id: 'k3Vq9ZtLw2M', updated: '2026-12-24T18:06:00+00:00' };
    expect((await post(signedNotice(YOUTUBE_NOTICE.changed(later)))).json().stored).toBe(true);
  });

  const live = () => db.sql`SELECT is_live, maybe_live_until FROM live_status`;
  const hours = (n: number) => new Date(NOW.getTime() + n * 3_600_000);

  it('makes the streamer maybe live for three hours, from the first time it comes', async () => {
    const notice = signedNotice(YOUTUBE_NOTICE.changed({ id: 'k3Vq9ZtLw2M' }));
    await post(notice);
    expect(await live()).toEqual([{ is_live: false, maybe_live_until: hours(3) }]);
    // Sent again an hour later, it is no news; one about another change is.
    now = hours(1);
    await post(notice);
    expect(await live()).toEqual([{ is_live: false, maybe_live_until: hours(3) }]);
    await post(signedNotice(YOUTUBE_NOTICE.deleted({ id: 'k3Vq9ZtLw2M' })));
    expect(await live()).toEqual([{ is_live: false, maybe_live_until: hours(4) }]);
  });

  it('stores nothing when the job cannot be queued, so that the hub sends it again', async () => {
    const down = buildServer({
      logLevel: 'silent',
      webhooks: youTubeWebhook({
        sql,
        queue: { ...queue, send: () => Promise.reject(new Error('no queue')) },
        secret: SECRET,
        clock: () => NOW,
      }),
    });
    const { headers, body } = signedNotice(YOUTUBE_NOTICE.changed({ id: 'k3Vq9ZtLw2M' }));
    const url = `/webhooks/youtube/${callbackId}`;
    const refused = await down.inject({ method: 'POST', url, headers, payload: body });
    expect(refused.statusCode).toBe(500);
    await down.close();
    expect(await events()).toEqual([]);
    expect(await live()).toEqual([]);
    expect((await post({ headers, body })).json().stored).toBe(true);
  });

  it('acknowledges and drops what is of no use to us', async () => {
    const changed = YOUTUBE_NOTICE.changed({ id: 'k3Vq9ZtLw2M' });
    const other = 'UCs0me0nesE1sesChanne1_b';
    const dropped = async (body: string, id = callbackId) => {
      const response = await post(signedNotice(body), id);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ received: true, stored: false });
    };
    // An address that is not one of ours, or never was one.
    await dropped(changed, '3f0c7a52-6a0e-4d0c-9d1c-5b1f6a7e8c90');
    await dropped(changed, 'not-an-id');
    // A video of another channel, and what is no notice at all.
    await dropped(YOUTUBE_NOTICE.changed({ id: 'k3Vq9ZtLw2M', channelId: other }));
    await dropped('<feed xmlns="http://www.w3.org/2005/Atom"/>');
    await dropped('not xml');
    await dropped('');
    // A channel we have stopped watching, while the hub still delivers.
    await forget();
    await dropped(changed);
    expect(await events()).toEqual([]);
    expect(await jobs()).toEqual([]);
    expect(await live()).toEqual([]);
  });

  it('stores nothing once the account is closed', async () => {
    await db.sql`UPDATE creators SET status = 'closed'`;
    const response = await post(signedNotice(YOUTUBE_NOTICE.changed({ id: 'k3Vq9ZtLw2M' })));
    await db.sql`UPDATE creators SET status = 'active'`;
    expect(response.json()).toMatchObject({ received: true, stored: false });
    expect(await events()).toEqual([]);
  });

  it('refuses a notice that is not signed, or not with our secret', async () => {
    const body = YOUTUBE_NOTICE.changed({ id: 'k3Vq9ZtLw2M' });
    const good = signedNotice(body);
    const { 'x-hub-signature': _signature, ...unsigned } = good.headers;
    for (const notice of [
      signedNotice(body, { secret: 'another-secret-another-secret-00' }),
      signedNotice(body, { signature: 'sha1=00' }),
      { ...good, body: body.replace('Night', 'Light') },
      { ...good, headers: unsigned },
    ]) {
      const response = await post(notice);
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('invalid_signature');
    }
    expect(await events()).toEqual([]);
  });

  it('logs neither its address, the channel, the video nor the secret', async () => {
    await call(webSubCall('subscribe'));
    await call(webSubCall('denied'));
    await call(webSubCall('subscribe'), 'not-an-id');
    await post(signedNotice(YOUTUBE_NOTICE.changed({ id: 'k3Vq9ZtLw2M' })));
    await post(signedNotice(YOUTUBE_NOTICE.deleted({ id: 'k3Vq9ZtLw2M' })));
    await post(signedNotice('<feed>k3Vq9ZtLw2M'));
    await post(signedNotice('<feed/>', { signature: 'sha1=00' }));
    const log = lines.join('');
    expect(log).toContain('/webhooks/youtube[redacted]');
    for (const secret of [callbackId, CHANNEL.id, SECRET, 'k3Vq9ZtLw2M', 'Night one']) {
      expect(log).not.toContain(secret);
    }
  });
});
