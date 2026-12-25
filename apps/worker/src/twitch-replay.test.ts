import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';

import {
  createAlerter,
  migrate,
  pgBossPolicy,
  recordVisit,
  TWITCH_EVENT_JOB,
  TWITCH_EVENT_POLICY,
  watchTwitchChannel,
} from '@sp/db';
import { seedPlay } from '@sp/db/fixtures';
import { createLogger, generateKeyEntry, hashIp, parseKeyring } from '@sp/domain';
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
import { activationCheckJob } from './activation';
import { enqueue, type JobContext, type JobDefinition, type JobEnvelope } from './jobs';
import { createBoss } from './queue';
import {
  activations,
  approveLinkEmails,
  forgetActivations,
  linkEmails,
  noteCards,
  seeded,
  tablesHolding,
  type CardTimes,
} from './replay';
import { streamPollJob } from './stream-poll';
import { twitchEventHandlers } from './twitch';
import { twitchEventJob } from './twitch-events';

/**
 * An evening on Twitch, replayed through what runs in production (M1b exit, AT-38): signed
 * EventSub messages go to the api's webhook, the jobs it queues to the worker's handler, and the
 * handler asks a Twitch whose list lags behind, as does the poll every ten minutes. Meanwhile people
 * open the streamers' links, and the activation check runs. Messages arrive late, twice and out of
 * order, and Twitch does not always answer. However it went, the same must be on record at the end:
 * who is live, the streams of our games, who became active by them (10.3), and not one word about
 * any other stream. And within an hour of a stream whose link nobody opened, its streamer has the
 * text that puts it right on their dashboard (10.4).
 */

const EVENING = Date.parse('2026-12-24T18:00:00.000Z');
const MINUTE = 60_000;
const ORIGIN = 'https://streamerpay.example';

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
    // Neither the category nor the title says that it is ours. Their creator copy does.
    creator: 'lanternfly',
    userId: '141980707',
    settings: [{ from: BEFORE, title: 'Lamps off, first try', category: 'chatting' }],
    streams: [{ id: '9773518261', from: 30, to: 110 }],
  },
  {
    // Only opens our game between two attempts at another one.
    creator: 'sleepyfox',
    userId: '141980708',
    settings: [{ from: BEFORE, title: 'Malenia, attempt 7', category: 'elden' }],
    streams: [{ id: '9873518261', from: 20, to: 100 }],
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
 * The streams that are ours, when each ended, and whether a viewer came through the link during it
 * or up to two hours after. No ID here is a row of zeros: the log's response times
 * (4.445990000000165) would seem to name one.
 */
const OURS = [
  { id: '9173518261', game: 'horror', ended: 120, link: 'works' },
  { id: '9373518261', game: 'horror', ended: 60, link: 'works' },
  { id: '9373518262', game: 'horror', ended: 125, link: 'works' },
  { id: '9373518263', game: null, ended: 180, link: 'works' },
  { id: '9473518261', game: 'horror', ended: 100, link: 'missing' },
  { id: '9773518261', game: 'cozy', ended: 110, link: 'works' },
];

/** Who plays what on their creator copy, from which minute on and for how many. */
const PLAYED = [
  { by: 'lanternfly', game: 'cozy', from: 45, minutes: 30 },
  { by: 'sleepyfox', game: 'horror', from: 40, minutes: 9 },
];
/** This one is known by nothing but that. */
const BY_PLAY = '9773518261';

/**
 * The streams whose link was missing at first, and when somebody came through it. While one is on
 * it is not said, nor of one that a viewer came to before it ended.
 */
const MISSED = [
  { id: '9373518261', until: 170 },
  { id: '9373518262', until: 170 },
  { id: '9473518261', until: null },
];

/** Who opens whose link, and when. */
const VISITS = [
  // Before our game is on, and never on a stream of ours.
  { to: 'mossyrook', at: 20, from: 'a viewer' },
  { to: 'creakydoor', at: 30, from: 'a viewer' },
  { to: 'riverrat', at: 170, from: 'a viewer' },
  { to: 'lanternfly', at: 100, from: 'a viewer' },
  // To see that it works.
  { to: 'teapot', at: 50, from: 'the streamer' },
] as const;

/** Whatever would say what somebody streams that is not ours, or who the stranger is. */
const OTHER_GAMES = [
  ...[CATEGORIES.elden.id, CATEGORIES.elden.name, 'Malenia'],
  ...[CATEGORIES.chatting.id, CATEGORIES.chatting.name, 'doors', 'Kettle cam', 'Mic check'],
  ...['A stranger', '555000111'],
];
const OTHER_STREAMS = CHANNELS.flatMap((channel) => channel.streams.map(({ id }) => id)).filter(
  (id) => !OURS.some((ours) => ours.id === id),
);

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
  let checkJob: JobDefinition<Record<string, never>>;
  const addresses = parseKeyring(generateKeyEntry(1), { min: 32, max: 64 }, 'IP_HASH_KEYS');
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
    await approveLinkEmails(db.sql);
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
      for (const { by, from, ...played } of PLAYED) {
        if (by !== creator) continue;
        const { creatorId } = channel;
        await seedPlay(db.sql, { creatorId, ...played, from: new Date(EVENING + from * MINUTE) });
      }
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
    // The send job does not run here: what waits stays to be seen.
    const mail = { queue: { send: () => Promise.resolve('job') }, origin: ORIGIN };
    checkJob = activationCheckJob({ sql, ...mail, clock });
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

  const holding = (words: readonly string[]) => tablesHolding(db.sql, words);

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
    await db.sql`DELETE FROM visits`;
    await db.sql`DELETE FROM messages`;
    await forgetActivations(db.sql);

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
    const runCheck = () =>
      checkJob.handler({}, { requestId: 'req_check', log } as unknown as JobContext);
    const visit = async ({ to, at, from }: (typeof VISITS)[number]) => {
      const [code] = await db.sql<{ id: string }[]>`
        SELECT id FROM creator_codes WHERE code = ${to.toUpperCase()}
      `;
      const ip = hashIp(addresses, '203.0.113.80');
      const written = await recordVisit(
        sql,
        {
          codeId: code?.id ?? '',
          tag: null,
          gameSlug: 'horror',
          at: new Date(EVENING + at * MINUTE),
          ip,
          deviceHash: null,
          browserFamily: 'chrome',
        },
        { isStreamer: from === 'the streamer', ipHashes: [ip.hash] },
        { knownBy: null, reload: false, windowSeconds: 1800 },
      );
      expect(written).toBe(true);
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
    for (const one of VISITS) actions.push({ at: one.at, run: () => visit(one) });
    // Every minute in production.
    for (let at = upTo(3); at < 340; at += 3) actions.push({ at, run: runCheck });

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
      if (next > 400) throw new Error('the evening does not end');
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
    const streams = await db.sql<
      { id: string; game: string | null; ended: Date | null; link: string }[]
    >`
      SELECT s.platform_stream_id AS id, g.slug AS game, s.ended_at AS ended,
             CASE WHEN s.link_status IN ('ok', 'fixed') THEN 'works' ELSE s.link_status END AS link
      FROM streams s LEFT JOIN games g ON g.id = s.game_id ORDER BY s.platform_stream_id
    `;
    const live = await db.sql<{ handle: string; is_live: boolean; since: Date }[]>`
      SELECT c.handle, l.is_live, l.since FROM live_status l
      JOIN creators c ON c.id = l.creator_id ORDER BY c.handle
    `;
    const opened = await db.sql<{ who: string; at: Date; source: string }[]>`
      SELECT c.handle AS who, f.occurred_at AS at, f.source
      FROM funnel_events f LEFT JOIN creators c ON c.id = f.subject_id
      WHERE f.event = 'creator.link_live' ORDER BY f.occurred_at
    `;
    const minutes = (at: Date | null) => at && (at.getTime() - EVENING) / MINUTE;
    return {
      streams: streams.map((row) => ({ ...row, ended: minutes(row.ended) })),
      active: (await activations(db.sql)).map((one) => ({ ...one, since: minutes(one.since) })),
      live: live.map((row) => ({ who: row.handle, live: row.is_live, since: minutes(row.since) })),
      opened: opened.map((row) => ({ ...row, at: minutes(row.at) })),
    };
  };
  /** Within the seconds Twitch takes to say so. */
  const about = (minutes: number) => expect.closeTo(minutes + 0.15, 0);
  /**
   * One since our game was on, which we hear of within minutes, and the other since the visit. Not
   * the streamer whose link only they themself opened, nor the one who never streamed ours.
   */
  const expectActive = (active: Awaited<ReturnType<typeof outcome>>['active']) => {
    expect(active).toEqual([
      { who: 'lanternfly', since: 100, source: 'activation_check' },
      { who: 'mossyrook', since: expect.any(Number), source: 'activation_check' },
      { who: 'riverrat', since: 170, source: 'activation_check' },
    ]);
    // What falls within the same few seconds is handled at once.
    expect(active[1]?.since).toBeGreaterThanOrEqual(39.9);
    expect(active[1]?.since).toBeLessThan(57);
  };
  /** Each link a viewer opened, from that visit on (11.7), whatever became of the messages. */
  const OPENED = [
    { who: 'mossyrook', at: 20, source: 'visit_logger' },
    { who: 'creakydoor', at: 30, source: 'visit_logger' },
    { who: 'lanternfly', at: 100, source: 'visit_logger' },
    { who: 'riverrat', at: 170, source: 'visit_logger' },
  ];

  it.each(Array.from({ length: 16 }, (_, seed) => seed))(
    'is detected right in any order, late or twice, and AT-38 holds (order %i)',
    async (seed) => {
      const cards = new Map<string, CardTimes>();
      await replay(seed, { afterEach: () => noteCards(sql, cards, { now: clock(), minute }) });
      const { streams, live, active, opened } = await outcome();
      expect(streams).toEqual(OURS.map((ours) => ({ ...ours, ended: about(ours.ended) })));
      expectActive(active);
      expect(opened).toEqual(OPENED);
      expect([...cards.keys()].sort()).toEqual(MISSED.map(({ id }) => id));
      for (const { id, until } of MISSED) {
        const [card, ours] = [cards.get(id), OURS.find((one) => one.id === id)];
        expect(card?.from).toBeGreaterThan(ours?.ended ?? 0);
        expect(card?.from).toBeLessThanOrEqual((ours?.ended ?? 0) + 60);
        if (until === null) expect(card?.to).toBeUndefined();
        // Of two streams, the later one has the card.
        else expect(card?.to).toBeLessThanOrEqual(until + 0.2);
      }
      // One email each: whoever has one waiting is offered no other, and a viewer ends the wait.
      const minutes = (at: Date | null) => at && (at.getTime() - EVENING) / MINUTE;
      const emails = (await linkEmails(db.sql, cards)).map(({ offered, stopped, ...email }) => {
        expect(minutes(offered)).toBeCloseTo(cards.get(email.about ?? '')?.from ?? 0, 2);
        return { ...email, stopped: minutes(stopped) };
      });
      expect(emails).toEqual([
        { to: 'riverrat', about: '9373518261', stopped: 170 },
        { to: 'teapot', about: '9473518261', stopped: null },
      ]);
      expect(live).toEqual([
        { who: 'blinker', live: false, since: about(33) },
        { who: 'creakydoor', live: false, since: about(150) },
        { who: 'lanternfly', live: false, since: about(110) },
        { who: 'mossyrook', live: false, since: about(200) },
        { who: 'riverrat', live: false, since: about(180) },
        { who: 'sleepyfox', live: false, since: about(100) },
        { who: 'teapot', live: false, since: about(150) },
      ]);
      const [followups] = await db.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM stream_followups f JOIN streams s ON s.id = f.stream_id
        WHERE (f.kind = 'recap' AND f.due_at = s.ended_at + interval '1 hour')
          OR (f.kind = 'activation_check' AND f.done_at IS NOT NULL)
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
      const { streams, live, active, opened } = await outcome();
      expect(live.filter((one) => one.live)).toEqual([]);
      // Twitch is asked about them only while we know that they are live. Whoever's start was lost
      // is not found by what they play.
      const byPlay = streams.some(({ id }) => id === BY_PLAY);
      const lanternfly = { who: 'lanternfly', since: 100, source: 'activation_check' };
      expect(active.some(({ who }) => who === 'lanternfly')).toBe(byPlay);
      expectActive(byPlay ? active : [lanternfly, ...active]);
      expect(opened).toEqual(OPENED);
      // Known by its category, a stream is found within ten minutes, and its end within twenty. Of
      // two channels, once both are off.
      for (const { id, game, ended } of OURS) {
        if (game === null || id === BY_PLAY) continue;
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
