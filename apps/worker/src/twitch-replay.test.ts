import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';

import {
  createAlerter,
  migrate,
  pgBossPolicy,
  TWITCH_EVENT_JOB,
  TWITCH_EVENT_POLICY,
  watchTwitchChannel,
} from '@sp/db';
import { createLogger } from '@sp/domain';
import { twitchHelix } from '@sp/integrations';
import {
  EVENTSUB,
  EVENTSUB_CALLBACK,
  EVENTSUB_FIXTURE_SECRET as SECRET,
  signedEventSub,
  TwitchStandIn,
} from '@sp/integrations/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import type { PgBoss } from 'pg-boss';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { startJobQueue, type JobQueue } from '../../api/src/queue';
import { buildServer, type ApiServer } from '../../api/src/server';
import { twitchWebhook } from '../../api/src/twitch-webhook';
import { enqueue, type JobContext, type JobDefinition, type JobEnvelope } from './jobs';
import { createBoss } from './queue';
import { streamPollJob } from './stream-poll';
import { twitchEventHandlers } from './twitch';
import { twitchEventJob } from './twitch-events';

/**
 * An evening on Twitch, replayed through what runs in production (M1b exit, AT-38): signed
 * EventSub messages go to the api's webhook, the jobs it queues to the worker's handler, and the
 * handler asks a Twitch whose list lags behind, as does the poll every ten minutes. Messages arrive
 * late, twice and out of order, and Twitch does not always answer. However it went, the same must
 * be on record at the end: who is live, the streams of our games, and not one word about any other.
 */

const EVENING = Date.parse('2026-12-24T18:00:00.000Z');
const MINUTE = 60_000;

/** What a channel is set to, from this minute on. */
interface Setting {
  from: number;
  title: string;
  category: 'horror' | 'elden' | 'chatting';
}
interface Channel {
  creator: string;
  userId: string;
  settings: Setting[];
  /** Its streams, from and to these minutes. */
  streams: { id: string; from: number; to: number }[];
}

/**
 * The IDs in this file are long enough not to turn up in a time or a UUID by chance. None is a row
 * of zeros either: the log's response times (4.445990000000165) would seem to name one.
 */
const CATEGORIES = {
  horror: { id: '1384592617', name: 'Horror game' },
  elden: { id: '1745202732', name: 'Elden Ring' },
  chatting: { id: '1509658110', name: 'Just Chatting' },
};
const BEFORE = -600;

const CHANNELS: Channel[] = [
  {
    // Plays ours for half an hour in the middle of a long evening, and another game after it.
    creator: 'mossyrook',
    userId: '141980701',
    settings: [
      { from: BEFORE, title: 'Malenia, attempt 41', category: 'elden' },
      { from: 40, title: 'Night one, lights off', category: 'horror' },
      { from: 70, title: 'MossyRook is back with Malenia', category: 'elden' },
    ],
    streams: [
      { id: '9173518261', from: 0, to: 120 },
      { id: '9173518262', from: 123, to: 200 },
    ],
  },
  {
    // Never streams ours: sets it between two streams, and thinks better of it.
    creator: 'creakydoor',
    userId: '141980702',
    settings: [
      { from: BEFORE, title: 'Talking about doors', category: 'chatting' },
      { from: 60.7, title: 'Night shift tonight?', category: 'horror' },
      { from: 62, title: 'No, doors after all', category: 'chatting' },
    ],
    streams: [
      { id: '9273518261', from: 0, to: 60 },
      { id: '9273518262', from: 62.5, to: 150 },
    ],
  },
  {
    // Restarts within seconds, and later has nothing of ours but the code in the title.
    creator: 'riverrat',
    userId: '141980703',
    settings: [
      { from: BEFORE, title: 'Blind run', category: 'horror' },
      { from: 130, title: 'Later today: code RIVERRAT', category: 'elden' },
    ],
    streams: [
      { id: '9373518261', from: 0, to: 60 },
      { id: '9373518262', from: 60.2, to: 125 },
      { id: '9373518263', from: 140, to: 180 },
    ],
  },
  {
    // Two channels, live on both at once.
    creator: 'teapot',
    userId: '141980704',
    settings: [{ from: BEFORE, title: 'Tea and terror', category: 'horror' }],
    streams: [{ id: '9473518261', from: 0, to: 100 }],
  },
  {
    creator: 'teapot',
    userId: '141980705',
    settings: [{ from: BEFORE, title: 'Kettle cam', category: 'chatting' }],
    streams: [{ id: '9573518261', from: 50, to: 150 }],
  },
  {
    // A stream so short that word of its end may well be handled first.
    creator: 'blinker',
    userId: '141980706',
    settings: [{ from: BEFORE, title: 'Mic check', category: 'chatting' }],
    streams: [{ id: '9673518261', from: 30, to: 33 }],
  },
  {
    // Somebody who never signed up, on our game.
    creator: '',
    userId: '555000111',
    settings: [{ from: BEFORE, title: 'A stranger on your game', category: 'horror' }],
    streams: [{ id: '9973518261', from: 10, to: 90 }],
  },
];

/**
 * The streams that are ours, and when each ended. No ID here is a row of zeros: the log's response
 * times (4.445990000000165) would seem to name one.
 */
const OURS = [
  { id: '9173518261', game: 'horror', ended: 120 },
  { id: '9373518261', game: 'horror', ended: 60 },
  { id: '9373518262', game: 'horror', ended: 125 },
  { id: '9373518263', game: null, ended: 180 },
  { id: '9473518261', game: 'horror', ended: 100 },
];

/** Whatever would say what somebody streams that is not ours, or who the stranger is. */
const OTHER_GAMES = [
  ...[CATEGORIES.elden.id, CATEGORIES.elden.name, 'Malenia'],
  ...[CATEGORIES.chatting.id, CATEGORIES.chatting.name, 'doors', 'Kettle cam', 'Mic check'],
  ...['A stranger', '555000111'],
];
const OTHER_STREAMS = CHANNELS.flatMap((channel) => channel.streams.map(({ id }) => id)).filter(
  (id) => !OURS.some((ours) => ours.id === id),
);

/** A seeded generator (mulberry32), so that an order that failed can be replayed. */
function seeded(seed: number): () => number {
  let state = seed * 0x9e3779b1;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const settingAt = ({ settings }: Channel, minute: number): Setting => {
  const setting = settings.findLast(({ from }) => from <= minute);
  if (!setting) throw new Error('a channel is always set to something');
  return setting;
};

// A whole evening, over and over: seconds each, and more on a busy machine.
describe('an evening of EventSub messages', { timeout: 60_000 }, () => {
  const db = useTestDatabase();
  let sql: postgres.Sql;
  let queue: JobQueue;
  let boss: PgBoss;
  let app: ApiServer;
  let twitch: TwitchStandIn;
  let eventJob: JobDefinition<{ eventId: string }>;
  let pollJob: JobDefinition<Record<string, never>>;
  /** Minutes into the evening. */
  let minute = 0;
  const clock = () => new Date(EVENING + minute * MINUTE);
  const lines: string[] = [];
  const logStream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(chunk.toString());
      done();
    },
  });
  const log = createLogger({ level: 'debug' }, logStream);

  beforeAll(async () => {
    await migrate(db.url);
    // As the application role, as in production.
    const options = '-c role=sp_app';
    sql = postgres(db.url, { max: 6, connection: { options }, onnotice: () => undefined });
    queue = await startJobQueue(
      db.url,
      [{ name: TWITCH_EVENT_JOB, policy: pgBossPolicy(TWITCH_EVENT_POLICY) }],
      { onError: () => undefined, pgOptions: options },
    );
    boss = createBoss(db.url, { pgOptions: options });
    boss.on('error', () => undefined);
    await boss.start();
    app = buildServer({
      logStream,
      webhooks: twitchWebhook({ sql, queue, secret: SECRET, clock }),
    });
    await db.sql`
      UPDATE games SET twitch_category_id = ${CATEGORIES.horror.id} WHERE slug = 'horror'
    `;
    for (const { creator, userId } of CHANNELS) {
      if (creator === '') continue;
      await db.sql`
        INSERT INTO users (email, email_normalized)
        VALUES (${`${creator}@example.test`}, ${`${creator}@example.test`}) ON CONFLICT DO NOTHING
      `;
      await db.sql`
        INSERT INTO creators (user_id, handle)
        SELECT id, ${creator} FROM users WHERE email_normalized = ${`${creator}@example.test`}
        ON CONFLICT DO NOTHING
      `;
      await db.sql`
        INSERT INTO creator_codes (code, creator_id, is_primary)
        SELECT upper(handle), id, true FROM creators WHERE handle = ${creator}
        ON CONFLICT DO NOTHING
      `;
      const [row] = await db.sql<{ id: string }[]>`
        SELECT id FROM creators WHERE handle = ${creator}
      `;
      const channel = { creatorId: row?.id ?? '', twitchUserId: userId, now: clock() };
      await sql.begin((tx) => watchTwitchChannel(tx, channel));
    }
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await app?.close();
    await queue?.stop();
    await boss?.stop({ graceful: false });
    await sql?.end({ timeout: 5 });
  });

  beforeEach(() => {
    twitch = new TwitchStandIn();
    const helix = twitchHelix(twitch.settings);
    pollJob = streamPollJob({ sql, helix, clock });
    const handlers = twitchEventHandlers({
      sql,
      helix,
      alerter: createAlerter(sql, async () => undefined, { clock }),
      clientId: 'clientid123456',
      callback: EVENTSUB_CALLBACK,
      secret: SECRET,
      clock,
    });
    eventJob = twitchEventJob({
      sql,
      handlers,
      clock,
      again: async (payload, requestId, startAfterSeconds) => {
        const id = await enqueue(boss, eventJob, payload, requestId, { startAfterSeconds });
        waiting.push({ id: id ?? '', at: minute + startAfterSeconds / 60 });
      },
    });
  });

  /** Jobs put off, and the minute they are due. */
  let waiting: { id: string; at: number }[] = [];

  const tables = async () => {
    const found = await db.sql<{ name: string }[]>`
      SELECT quote_ident(table_schema) || '.' || quote_ident(table_name) AS name
      FROM information_schema.tables
      WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')
    `;
    return found.map(({ name }) => name);
  };
  /** Where any of these words is, in every table of every schema, the job queue's included. */
  const holding = async (words: readonly string[]): Promise<string[]> => {
    const each = (await tables()).map(
      (name) => `SELECT '${name}' AS name WHERE EXISTS (
        SELECT 1 FROM ${name} t, unnest($1::text[]) w WHERE position(w IN t::text) > 0)`,
    );
    const found = await db.sql.unsafe<{ name: string }[]>(each.join(' UNION ALL '), [[...words]]);
    return found.map(({ name }) => name);
  };

  /** Plays the evening in an order that the seed decides; `lost` of its messages never arrive. */
  async function replay(
    seed: number,
    { lost = 0, afterEach }: { lost?: number; afterEach?: () => Promise<void> } = {},
  ) {
    const random = seeded(seed);
    const upTo = (minutes: number) => random() * minutes;
    const actions: { at: number; run: () => Promise<unknown> }[] = [];
    waiting = [];
    lines.length = 0;
    await db.sql`DELETE FROM pgboss.job`;
    await db.sql`DELETE FROM provider_events`;
    await db.sql`DELETE FROM streams`;
    await db.sql`DELETE FROM live_status`;

    const runJobs = async () => {
      const jobs = await boss.fetch<JobEnvelope<{ eventId: string }>>(TWITCH_EVENT_JOB, {
        batchSize: 4,
      });
      await Promise.all(
        jobs.map(async (job) => {
          const { requestId, payload } = job.data;
          const context = { requestId, log } as unknown as JobContext;
          try {
            await eventJob.handler(payload, context);
            await boss.complete(TWITCH_EVENT_JOB, job.id);
          } catch (error) {
            log.error({ err: error }, 'job failed');
            await boss.fail(TWITCH_EVENT_JOB, job.id);
            waiting.push({ id: job.id, at: minute + 0.2 });
          }
        }),
      );
      return jobs.length;
    };
    const runPoll = async (again: boolean): Promise<void> => {
      const context = { log, signal: new AbortController().signal } as unknown as JobContext;
      // The queue is looked at every two seconds, so nothing in it is minutes old by now.
      while ((await runJobs()) > 0);
      try {
        await pollJob.handler({}, context);
      } catch (error) {
        log.error({ err: error }, 'job failed');
        if (again) actions.push({ at: minute + 1, run: () => runPoll(false) });
      }
    };
    const send = (sent: number, body: object) => {
      if (random() < lost) return;
      const message = signedEventSub(body, new Date(EVENING + sent * MINUTE), { id: randomUUID() });
      const deliver = async () => {
        const { statusCode } = await app.inject({
          method: 'POST',
          url: '/webhooks/twitch',
          headers: message.headers,
          payload: message.body,
        });
        expect(statusCode).toBe(200);
      };
      // Mostly at once, sometimes minutes late; now and then twice.
      const arrives = sent + (random() < 0.7 ? upTo(0.1) : upTo(3));
      actions.push({ at: arrives, run: deliver });
      if (random() < 0.2) actions.push({ at: arrives + (random() < 0.5 ? 0 : 1), run: deliver });
      actions.push({ at: arrives + upTo(0.5), run: runJobs });
    };

    for (const channel of CHANNELS) {
      const { userId } = channel;
      for (const { id: streamId, from, to } of channel.streams) {
        const startedAt = new Date(EVENING + from * MINUTE).toISOString();
        send(from + upTo(0.3), EVENTSUB.streamOnline({ userId, streamId, startedAt }));
        send(to + upTo(0.3), EVENTSUB.streamOffline({ userId, streamId }));
      }
      for (const { from, title, category } of channel.settings) {
        if (from === BEFORE) continue;
        const { id: categoryId, name: categoryName } = CATEGORIES[category];
        send(from, EVENTSUB.channelUpdate({ userId, title, categoryId, categoryName }));
      }
    }
    for (let at = 5; at < 250; at += 10) actions.push({ at, run: () => runPoll(true) });

    const step = async (at: number, run: (() => Promise<unknown>)[]) => {
      minute = Math.max(minute, at);
      // What Twitch lists now is how things were up to two minutes ago.
      const then = minute - upTo(2);
      twitch.live.clear();
      for (const channel of CHANNELS) {
        const on = channel.streams.find(({ from, to }) => from <= then && then < to);
        if (!on) continue;
        const { title, category } = settingAt(channel, then);
        const { id: gameId, name: gameName } = CATEGORIES[category];
        const startedAt = new Date(EVENING + on.from * MINUTE);
        twitch.live.set(channel.userId, { id: on.id, gameId, gameName, title, startedAt });
      }
      // An outage of a few calls now and then, within two minutes: ten tries in a row do not fail,
      // nor do two polls.
      if (minute > outage + 2) twitch.recover();
      if (minute > outage + 12 && random() < 0.2) {
        twitch.fail(random() < 0.5 ? 503 : 429, /^GET streams/, 3);
        outage = minute;
      }
      await Promise.all(run.map((one) => one()));
      await afterEach?.();
    };

    let outage = 0;
    minute = 0;
    while (actions.length > 0 || waiting.length > 0) {
      const next = Math.min(...actions.map(({ at }) => at), ...waiting.map(({ at }) => at));
      if (next > 300) throw new Error('the evening does not end');
      // What falls within the same few seconds happens at once.
      const now = actions.filter(({ at }) => at <= next + 0.1);
      actions.splice(0, actions.length, ...actions.filter(({ at }) => at > next + 0.1));
      const due = waiting.filter(({ at }) => at <= next + 0.1).map(({ id }) => id);
      waiting = waiting.filter(({ at }) => at > next + 0.1);
      await db.sql`UPDATE pgboss.job SET start_after = now() WHERE id = ANY (${due}::uuid[])`;
      const runs = due.length > 0 ? [runJobs] : [];
      await step(next, [...now.map(({ run }) => run), ...runs]);
    }
    // Whatever a batch of four left behind.
    for (let i = 0; i < 20; i += 1) await step(minute + 0.1, [runJobs]);
  }

  const outcome = async () => {
    const streams = await db.sql<{ id: string; game: string | null; ended: Date | null }[]>`
      SELECT s.platform_stream_id AS id, g.slug AS game, s.ended_at AS ended
      FROM streams s LEFT JOIN games g ON g.id = s.game_id ORDER BY s.platform_stream_id
    `;
    const live = await db.sql<{ handle: string; is_live: boolean; since: Date }[]>`
      SELECT c.handle, l.is_live, l.since FROM live_status l
      JOIN creators c ON c.id = l.creator_id ORDER BY c.handle
    `;
    const minutes = (at: Date | null) => at && (at.getTime() - EVENING) / MINUTE;
    return {
      streams: streams.map(({ id, game, ended }) => ({ id, game, ended: minutes(ended) })),
      live: live.map((row) => ({ who: row.handle, live: row.is_live, since: minutes(row.since) })),
    };
  };
  /** Within the seconds Twitch takes to say so. */
  const about = (minutes: number) => expect.closeTo(minutes + 0.15, 0);

  it.each(Array.from({ length: 16 }, (_, seed) => seed))(
    'is detected right in any order, late or twice, and AT-38 holds (order %i)',
    async (seed) => {
      await replay(seed);
      const { streams, live } = await outcome();
      expect(streams).toEqual(
        OURS.map(({ id, game, ended }) => ({ id, game, ended: about(ended) })),
      );
      expect(live).toEqual([
        { who: 'blinker', live: false, since: about(33) },
        { who: 'creakydoor', live: false, since: about(150) },
        { who: 'mossyrook', live: false, since: about(200) },
        { who: 'riverrat', live: false, since: about(180) },
        { who: 'teapot', live: false, since: about(150) },
      ]);
      const [followups] = await db.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM stream_followups f JOIN streams s ON s.id = f.stream_id
        WHERE f.due_at = s.ended_at + CASE f.kind WHEN 'recap' THEN interval '1 hour'
                                                 ELSE interval '0' END
      `;
      expect(followups?.n).toBe(2 * OURS.length);

      // AT-38: of the other streams nothing is left in any table, the queue's among them.
      expect(await holding([...OTHER_GAMES, ...OTHER_STREAMS])).toEqual([]);
      const [left] = await db.sql<{ jobs: number; open: number; payloads: object[] }[]>`
        SELECT (SELECT count(*)::int FROM pgboss.job WHERE state <> 'completed') AS jobs,
               (SELECT count(*)::int FROM provider_events WHERE processed_at IS NULL) AS open,
               (SELECT array_agg(DISTINCT payload) FROM provider_events) AS payloads
      `;
      expect(left).toEqual({ jobs: 0, open: 0, payloads: [{}] });
    },
  );

  it.each(Array.from({ length: 8 }, (_, seed) => 100 + seed))(
    'is put right by the poll when half the messages are lost (order %i)',
    async (seed) => {
      await replay(seed, { lost: 0.5 });
      const { streams, live } = await outcome();
      expect(live.filter((one) => one.live)).toEqual([]);
      // Known by its category, a stream is found within ten minutes, and its end within twenty. Of
      // two channels, once both are off.
      for (const { id, game, ended } of OURS) {
        if (game === null) continue;
        const found = streams.find((one) => one.id === id);
        expect(found).toMatchObject({ id, game });
        expect(found?.ended).toBeGreaterThanOrEqual(ended);
        expect(found?.ended).toBeLessThanOrEqual((id === '9473518261' ? 150 : ended) + 25);
      }
      expect(await holding(OTHER_GAMES)).toEqual([]);
    },
  );

  it('AT-38: events for streams of other games are not stored, at any moment, nor logged', async () => {
    let steps = 0;
    const seen = new Set<string>();
    const afterEach = async () => {
      steps += 1;
      expect(await holding(OTHER_GAMES)).toEqual([]);
      for (const name of await holding(['Night one, lights off'])) seen.add(name);
    };
    await replay(1_000, { afterEach });
    expect(steps).toBeGreaterThan(30);
    // The same search does find what is ours: on its way, and on record.
    expect([...seen].sort()).toEqual(['public.provider_events', 'public.streams']);

    // The log says what was done, and neither with which game nor whose stream it was.
    const logged = lines.join('');
    expect(logged).toContain('handled a Twitch event');
    expect(logged).toContain('live with one of our games');
    // Of the stranger on our game, that there is one.
    expect(logged).toContain('"others":1');
    const titles = CHANNELS.flatMap(({ settings }) => settings.map(({ title }) => title));
    const channels = CHANNELS.map(({ userId }) => userId);
    const ours = [CATEGORIES.horror.id, CATEGORIES.horror.name, ...OURS.map(({ id }) => id)];
    for (const word of [...OTHER_GAMES, ...OTHER_STREAMS, ...titles, ...channels, ...ours]) {
      expect(logged).not.toContain(word);
    }
  });
});
