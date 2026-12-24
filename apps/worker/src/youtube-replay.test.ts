import { Writable } from 'node:stream';

import {
  forgetYouTubeChannel,
  migrate,
  pgBossPolicy,
  watchYouTubeChannel,
  YOUTUBE_NOTICE_JOB,
  YOUTUBE_NOTICE_POLICY,
} from '@sp/db';
import { createLogger } from '@sp/domain';
import { youTubeApi } from '@sp/integrations';
import {
  signedNotice,
  WEBSUB_FIXTURE_SECRET as SECRET,
  YOUTUBE_NOTICE,
  YouTubeStandIn,
  type HostedVideo,
} from '@sp/integrations/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import type { PgBoss } from 'pg-boss';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { startJobQueue, type JobQueue } from '../../api/src/queue';
import { buildServer, type ApiServer } from '../../api/src/server';
import { youTubeWebhook } from '../../api/src/youtube-webhook';
import { enqueue, type JobContext, type JobDefinition, type JobEnvelope } from './jobs';
import { createBoss } from './queue';
import { seeded, tablesHolding } from './replay';
import { youTubeNoticeJob } from './youtube-notices';

/**
 * An evening of uploads, replayed through what runs in production (M1b exit, AT-38): the hub's
 * signed notices go to the api's webhook, the jobs it queues to the worker's handler, and the
 * handler asks a YouTube that does not always answer, and is a little late to know a new video.
 * Notices come late, twice and out of order. However it went, the same must be on record at the
 * end: our videos as they are now, and not one word about any other.
 */

const EVENING = Date.parse('2026-12-24T18:00:00.000Z');
const MINUTE = 60_000;
/** Midnight in California, when the quota starts again. */
const QUOTA_DAY = 14 * 60;

/** What becomes of a video, from this minute on; null when it is deleted. */
type Change = { from: number } & (Pick<HostedVideo, 'title' | 'privacy'> | { deleted: true });
interface Video {
  id: string;
  description?: string;
  tags?: string[];
  changes: Change[];
}
interface Channel {
  creator: string;
  id: string;
  /** From this minute on we no longer watch it. */
  leaves?: number;
  videos: Video[];
}

const CHANNELS: Channel[] = [
  {
    creator: 'mossyrook',
    id: 'UCm0ssyR00kPlaysH0rr0r_a',
    videos: [
      {
        id: 'mR1xNq7ZtLw',
        changes: [
          { from: 0, title: 'NightShift, part 1' },
          { from: 30, title: 'NightShift, part 1 (all endings)' },
        ],
      },
      {
        // Another game's, however often it is renamed.
        id: 'mR2vHk4PsQe',
        description: 'My code MOSSYROOK is in my bio',
        changes: [
          { from: 10, title: 'Malenia, attempt 41' },
          { from: 40, title: 'Malenia, attempt 42' },
        ],
      },
      {
        // Published before it had a name.
        id: 'mR3dYb8GuJa',
        changes: [
          { from: 20, title: 'Untitled 7' },
          { from: 25, title: 'SZR, a first look' },
        ],
      },
    ],
  },
  {
    creator: 'creakydoor',
    id: 'UCcreakyD00rAndHinges_bb',
    videos: [
      {
        // Named after our game by mistake.
        id: 'cD1wEo5TfXc',
        changes: [
          { from: 5, title: 'NightShift door tour' },
          { from: 50, title: 'Oak door tour' },
        ],
      },
      {
        id: 'cD2zIu9RmVn',
        changes: [
          { from: 15, title: 'NightShift: every door' },
          { from: 60, title: 'NightShift: every door', privacy: 'private' },
        ],
      },
      {
        // Private for ten minutes: the notices of the two changes may well come the wrong way round.
        id: 'cD3kAp6ShBm',
        changes: [
          { from: 20, title: 'NightShift: the last door' },
          { from: 35, title: 'NightShift: the last door', privacy: 'private' },
          { from: 45, title: 'NightShift: the last door (fixed)' },
        ],
      },
      {
        id: 'cD4gOl3WjKr',
        changes: [
          { from: 25, title: 'Pine door tour' },
          { from: 70, deleted: true },
        ],
      },
    ],
  },
  {
    creator: 'riverrat',
    id: 'UCriverRatRunsBl1nd_c0c0',
    videos: [
      {
        id: 'rR1tMf2XyUh',
        description: 'Tonight: NightShift.\nSocials below.',
        changes: [
          { from: 8, title: 'I should not have opened that' },
          { from: 90, deleted: true },
        ],
      },
      {
        id: 'rR2nCd7LiEq',
        tags: ['horror', 'szr'],
        changes: [{ from: 12, title: 'Sand everywhere' }],
      },
      {
        // For friends first.
        id: 'rR3bWs4OgPz',
        changes: [
          { from: 30, title: 'NightShift rough cut', privacy: 'unlisted' },
          { from: 55, title: 'NightShift final cut' },
        ],
      },
    ],
  },
  {
    // Leaves us in the middle of the evening, and goes on publishing.
    creator: 'passerby',
    id: 'UCpasserbyWalksAway_dddd',
    leaves: 45,
    videos: [
      { id: 'pB1aZx5CvNt', changes: [{ from: 5, title: 'NightShift on my way out' }] },
      { id: 'pB2sQj8FkMd', changes: [{ from: 60, title: 'NightShift without you' }] },
    ],
  },
];

/** What is ours when the evening is over. */
const OURS = [
  { id: 'cD3kAp6ShBm', game: 'horror', title: 'NightShift: the last door (fixed)' },
  { id: 'mR1xNq7ZtLw', game: 'horror', title: 'NightShift, part 1 (all endings)' },
  { id: 'mR3dYb8GuJa', game: 'szr', title: 'SZR, a first look' },
  { id: 'rR2nCd7LiEq', game: 'szr', title: 'Sand everywhere' },
  { id: 'rR3bWs4OgPz', game: 'horror', title: 'NightShift final cut' },
];

const VIDEOS = CHANNELS.flatMap(({ videos }) => videos);
const OTHER_IDS = VIDEOS.map(({ id }) => id).filter((id) => !OURS.some((ours) => ours.id === id));
/** The words of videos that are about something else, at one time or for good. */
const OTHER_WORDS = ['Malenia', 'my bio', 'Untitled 7', 'Oak door', 'Pine door'];

// A whole evening, over and over: seconds each, and more on a busy machine.
describe('an evening of WebSub notices', { timeout: 60_000 }, () => {
  const db = useTestDatabase();
  let sql: postgres.Sql;
  let queue: JobQueue;
  let boss: PgBoss;
  let app: ApiServer;
  let youTube: YouTubeStandIn;
  let noticeJob: JobDefinition<{ eventId: string }>;
  const creators = new Map<string, string>();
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
  /** Jobs put off, and the minute they are due. */
  let waiting: { id: string; at: number }[] = [];

  beforeAll(async () => {
    await migrate(db.url);
    // As the application role, as in production.
    const options = '-c role=sp_app';
    sql = postgres(db.url, { max: 6, connection: { options }, onnotice: () => undefined });
    queue = await startJobQueue(
      db.url,
      [{ name: YOUTUBE_NOTICE_JOB, policy: pgBossPolicy(YOUTUBE_NOTICE_POLICY) }],
      { onError: () => undefined, pgOptions: options },
    );
    boss = createBoss(db.url, { pgOptions: options });
    boss.on('error', () => undefined);
    await boss.start();
    app = buildServer({
      logStream,
      webhooks: youTubeWebhook({ sql, queue, secret: SECRET, clock }),
    });
    await db.sql`UPDATE games SET stream_names = ARRAY['NightShift'] WHERE slug = 'horror'`;
    await db.sql`UPDATE games SET stream_names = ARRAY['SZR'] WHERE slug = 'szr'`;
    for (const { creator } of CHANNELS) {
      const email = `${creator}@example.test`;
      const [row] = await db.sql<{ id: string }[]>`
        WITH u AS (
          INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
        )
        INSERT INTO creators (user_id, handle) SELECT id, ${creator} FROM u RETURNING id
      `;
      creators.set(creator, row?.id ?? '');
    }
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await app?.close();
    await queue?.stop();
    await boss?.stop({ graceful: false });
    await sql?.end({ timeout: 5 });
  });

  beforeEach(() => {
    youTube = new YouTubeStandIn();
    noticeJob = youTubeNoticeJob({
      sql,
      youTube: youTubeApi(youTube.settings),
      clock,
      again: async (payload, requestId, startAfterSeconds) => {
        const id = await enqueue(boss, noticeJob, payload, requestId, { startAfterSeconds });
        waiting.push({ id: id ?? '', at: minute + startAfterSeconds / 60 });
      },
    });
  });

  const holding = (words: readonly string[]) => tablesHolding(db.sql, words);

  /** Plays the evening in an order that the seed decides. */
  async function replay(seed: number, afterEach?: () => Promise<void>) {
    const random = seeded(seed);
    const upTo = (minutes: number) => random() * minutes;
    const actions: { at: number; run: () => Promise<unknown> }[] = [];
    waiting = [];
    lines.length = 0;
    await db.sql`DELETE FROM pgboss.job`;
    await db.sql`DELETE FROM provider_events`;
    await db.sql`DELETE FROM videos`;
    await db.sql`DELETE FROM websub_subscriptions`;
    for (const { creator, id: channelId } of CHANNELS) {
      const watched = { creatorId: creators.get(creator) ?? '', channelId, now: clock() };
      await sql.begin((tx) => watchYouTubeChannel(tx, watched));
    }
    const addresses = new Map(
      (
        await db.sql<{ channel: string; address: string }[]>`
          SELECT channel_id AS channel, callback_id AS address FROM websub_subscriptions
        `
      ).map(({ channel, address }) => [channel, `/webhooks/youtube/${address}`]),
    );

    /** Four at a time, until there are none: the queue is looked at every two seconds. */
    const runJobs = async (): Promise<void> => {
      const jobs = await boss.fetch<JobEnvelope<{ eventId: string }>>(YOUTUBE_NOTICE_JOB, {
        batchSize: 4,
      });
      if (jobs.length === 0) return;
      await Promise.all(
        jobs.map(async (job) => {
          const { requestId, payload } = job.data;
          const context = { requestId, log } as unknown as JobContext;
          try {
            await noticeJob.handler(payload, context);
            await boss.complete(YOUTUBE_NOTICE_JOB, job.id);
          } catch (error) {
            log.error({ err: error }, 'job failed');
            await boss.fail(YOUTUBE_NOTICE_JOB, job.id, error as object);
            waiting.push({ id: job.id, at: minute + 1 });
          }
        }),
      );
      return runJobs();
    };
    const send = (sent: number, channel: Channel, body: string) => {
      const { headers } = signedNotice(body);
      const deliver = async () => {
        const url = addresses.get(channel.id) ?? '';
        const { statusCode } = await app.inject({ method: 'POST', url, headers, payload: body });
        expect(statusCode).toBe(200);
      };
      // Mostly within a minute, sometimes much later; now and then twice.
      const arrives = sent + (random() < 0.6 ? upTo(1) : upTo(20));
      actions.push({ at: arrives, run: deliver });
      if (random() < 0.3) actions.push({ at: arrives + (random() < 0.5 ? 0 : 15), run: deliver });
      // The queue may be looked at in the moment it arrives, and is in any case a little later.
      actions.push({ at: arrives + upTo(1), run: runJobs }, { at: arrives + 1.2, run: runJobs });
    };

    for (const channel of CHANNELS) {
      const { id: channelId, leaves } = channel;
      if (leaves) {
        const leave = () =>
          sql.begin((tx) => forgetYouTubeChannel(tx, { channelId, now: clock() }));
        actions.push({ at: leaves, run: leave });
      }
      for (const { id, changes } of channel.videos) {
        for (const change of changes) {
          const updated = new Date(EVENING + change.from * MINUTE).toISOString();
          const hidden = 'deleted' in change || change.privacy === 'private';
          // Of an unlisted video the feed says nothing.
          if (!hidden && change.privacy === 'unlisted') continue;
          const title = 'title' in change ? { title: change.title } : {};
          const video = { id, channelId, updated, ...title };
          send(change.from, channel, YOUTUBE_NOTICE[hidden ? 'deleted' : 'changed'](video));
        }
      }
    }

    /** What YouTube shows now. A new video takes it up to two minutes. */
    const lags = new Map(VIDEOS.map(({ id }) => [id, upTo(2)]));
    const show = () => {
      youTube.videos.clear();
      for (const { id: channelId, videos } of CHANNELS) {
        for (const { id, description = '', tags = [], changes } of videos) {
          const now = changes.findLast(({ from }) => from <= minute);
          if (!now || 'deleted' in now) continue;
          if (minute < (changes[0]?.from ?? 0) + (lags.get(id) ?? 0)) continue;
          youTube.videos.set(id, { channelId, description, tags, ...now });
        }
      }
    };

    /** The day's quota is used up for a while in some evenings. */
    const spent = random() < 0.4 ? 20 + upTo(60) : Number.POSITIVE_INFINITY;
    let outage = 0;
    const step = async (at: number, run: (() => Promise<unknown>)[]) => {
      minute = Math.max(minute, at);
      show();
      if (minute > spent && minute < QUOTA_DAY) {
        youTube.recover();
        youTube.fail('quotaExceeded', 100);
      } else if (minute > outage + 2) {
        youTube.recover();
        if (minute > outage + 12 && random() < 0.2) {
          youTube.fail(random() < 0.5 ? 503 : new TypeError('fetch failed'), 3);
          outage = minute;
        }
      }
      await Promise.all(run.map((one) => one()));
      await afterEach?.();
    };

    minute = 0;
    while (actions.length > 0 || waiting.length > 0) {
      const next = Math.min(...actions.map(({ at }) => at), ...waiting.map(({ at }) => at));
      if (next > QUOTA_DAY + 60) throw new Error('the evening does not end');
      // What falls within the same few seconds happens at once.
      const now = actions.filter(({ at }) => at <= next + 0.1);
      actions.splice(0, actions.length, ...actions.filter(({ at }) => at > next + 0.1));
      const due = waiting.filter(({ at }) => at <= next + 0.1).map(({ id }) => id);
      waiting = waiting.filter(({ at }) => at > next + 0.1);
      await db.sql`UPDATE pgboss.job SET start_after = now() WHERE id = ANY (${due}::uuid[])`;
      const runs = due.length > 0 ? [runJobs] : [];
      await step(next, [...now.map(({ run }) => run), ...runs]);
    }
  }

  it.each(Array.from({ length: 16 }, (_, seed) => seed))(
    'is detected right in any order, late or twice, and AT-38 holds (order %i)',
    async (seed) => {
      await replay(seed);
      const videos = await db.sql`
        SELECT v.platform_video_id AS id, g.slug AS game, v.title
        FROM videos v LEFT JOIN games g ON g.id = v.game_id ORDER BY v.platform_video_id
      `;
      expect([...videos]).toEqual(OURS);

      // AT-38: of the other videos nothing is left in any table, the queue's among them.
      expect(await holding([...OTHER_WORDS, ...OTHER_IDS])).toEqual([]);
      const [left] = await db.sql<{ jobs: number; open: number; payloads: object[] }[]>`
        SELECT (SELECT count(*)::int FROM pgboss.job WHERE state <> 'completed') AS jobs,
               (SELECT count(*)::int FROM provider_events WHERE processed_at IS NULL) AS open,
               (SELECT array_agg(DISTINCT payload) FROM provider_events) AS payloads
      `;
      expect(left).toEqual({ jobs: 0, open: 0, payloads: [{}] });
    },
  );

  it('AT-38: videos about other games are not stored, at any moment, nor logged', async () => {
    let steps = 0;
    const ids = new Set<string>();
    const words = new Set<string>();
    await replay(1_001, async () => {
      steps += 1;
      expect(await holding(OTHER_WORDS)).toEqual([]);
      for (const name of await holding(['mR2vHk4PsQe'])) ids.add(name);
      for (const name of await holding(['NightShift, part 1'])) words.add(name);
    });
    expect(steps).toBeGreaterThan(30);
    // Until it has been looked up, which video a notice is about is known, and nowhere else.
    expect([...ids]).toEqual(['public.provider_events']);
    // The same search does find what is ours.
    expect([...words]).toEqual(['public.videos']);
    // One look-up for each notice, a second for a video not shown yet, and never a search.
    expect(youTube.calls.every((call) => call.startsWith('videos.list '))).toBe(true);

    const logged = lines.join('');
    expect(logged).toContain('handled a YouTube notice');
    const titles = VIDEOS.flatMap(({ changes }) =>
      changes.flatMap((change) => ('title' in change && change.title ? [change.title] : [])),
    );
    const everyone = [...VIDEOS, ...CHANNELS].map(({ id }) => id);
    for (const word of [...OTHER_WORDS, ...titles, ...everyone, 'NightShift']) {
      expect(logged).not.toContain(word);
    }
  });
});
