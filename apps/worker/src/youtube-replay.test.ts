import { Writable } from 'node:stream';

import { YOUTUBE_MONITORING_UNITS } from '@sp/config';
import {
  forgetYouTubeChannel,
  migrate,
  pgBossPolicy,
  watchYouTubeChannel,
  YOUTUBE_NOTICE_JOB,
  YOUTUBE_NOTICE_POLICY,
  youTubeMeter,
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
import {
  activations,
  approveLinkEmails,
  forgetActivations,
  linkEmails,
  noteCards,
  seeded,
  tablesByWord,
  tablesHolding,
  type CardTimes,
} from './replay';
import { linkCheckJob } from './youtube-links';
import { youTubeLiveJob } from './youtube-live';
import { youTubeNoticeJob } from './youtube-notices';
import { uploadPollJob } from './youtube-uploads';

/**
 * An evening of uploads and streams, replayed through what runs in production (M1b exit, AT-38):
 * the hub's signed notices go to the api's webhook, the jobs it queues to the worker's handler, the
 * check of who is live runs every minute, the one of the links under our videos every other, and
 * the look at the uploads some time in between. All of them ask a YouTube that does not always
 * answer, and is a little late to know a new video. Notices come late, twice and out of order, or
 * not at all when a stream begins. However it went, the same must be on record at the end: our
 * videos as they are now and whether their links work, who became active by that (10.3), who is
 * live, and not one word about any other video.
 */

const EVENING = Date.parse('2026-12-24T18:00:00.000Z');
const MINUTE = 60_000;
const at = (minutes: number) => new Date(EVENING + minutes * MINUTE);
/** The minute by which everything has happened, and has been looked at once more. */
const OVER = 150;
/** They have been with us since long before it. */
const MONTH = 30 * 24 * 60;
/** Midnight in California, when the quota starts again. */
const QUOTA_DAY = 14 * 60;

/** What a video is from this minute on. */
type Change = {
  from: number;
  /** No notice says so. */
  silent?: true;
} & (Omit<HostedVideo, 'channelId' | 'tags'> | { deleted: true });
interface Video {
  id: string;
  /** Unless a change gives it another. */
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

const SITE = 'https://streamerpay.example';
/** A short link: out of order at first, and then it leads to mossyrook's own page. */
const SHORT_LINK = 'https://go.example/m0ss';
const LINK_WORKS_FROM = 50;

const CHANNELS: Channel[] = [
  {
    creator: 'mossyrook',
    id: 'UCm0ssyR00kPlaysH0rr0r_a',
    videos: [
      {
        // Its link is forgotten, and comes with an edit once nobody looks for it every few minutes.
        id: 'mR1xNq7ZtLw',
        description: 'Socials: https://social.example/mossyrook',
        changes: [
          { from: 0, title: 'NightShift, part 1' },
          {
            ...{ from: 75, title: 'NightShift, part 1 (all endings)' },
            description: `Get it: ${SITE}/games/horror?code=MOSSYROOK`,
          },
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
        description: `Mine: ${SHORT_LINK}`,
        changes: [
          { from: 20, title: 'Untitled 7' },
          { from: 25, title: 'SZR, a first look' },
        ],
      },
      {
        // Live, and YouTube does not say so before its title is changed.
        id: 'mR4eTw6KxSv',
        changes: [
          {
            ...{ from: 35, silent: true, title: 'NightShift, live' },
            ...{ broadcast: 'live', startedAt: at(35) },
          },
          { from: 44, title: 'NightShift: the attic', broadcast: 'live', startedAt: at(35) },
          { from: 75, title: 'NightShift: the attic', startedAt: at(35), endedAt: at(75) },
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
        // Its link sells for somebody else.
        id: 'cD3kAp6ShBm',
        description: `Buy it: ${SITE}/games/horror?code=MOSSYROOK`,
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
      {
        // Live with another game; that it has ended comes to light by looking.
        id: 'cD5xQb7NrYh',
        changes: [
          { from: 12, title: 'Radahn with a spoon', broadcast: 'live', startedAt: at(12) },
          {
            ...{ from: 65, silent: true, title: 'Radahn with a spoon' },
            ...{ startedAt: at(12), endedAt: at(65) },
          },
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
        // A Short.
        id: 'rR2nCd7LiEq',
        description: 'Tell them code: RiverRat',
        tags: ['horror', 'szr'],
        changes: [{ from: 12, title: 'Sand everywhere', duration: 'PT58S', shape: [1080, 1920] }],
      },
      {
        // For friends first.
        id: 'rR3bWs4OgPz',
        changes: [
          { from: 30, title: 'NightShift rough cut', privacy: 'unlisted' },
          { from: 55, title: 'NightShift final cut' },
        ],
      },
      {
        // A premiere. Its first notice is the last word of it.
        id: 'rR4gFk9HtUp',
        changes: [
          {
            ...{ from: 16, title: 'NightShift, the movie' },
            ...{ broadcast: 'upcoming', scheduledStartAt: at(60) },
          },
          {
            ...{ from: 60, silent: true, title: 'NightShift, the movie' },
            ...{ broadcast: 'live', scheduledStartAt: at(60), startedAt: at(60) },
          },
          {
            ...{ from: 72, silent: true, title: 'NightShift, the movie' },
            ...{ scheduledStartAt: at(60), startedAt: at(60), endedAt: at(72) },
          },
        ],
      },
      {
        // Announced, never begun, and taken down without a word.
        id: 'rR5jLc1MzWe',
        changes: [
          {
            ...{ from: 18, title: 'Rennala for charity' },
            ...{ broadcast: 'upcoming', scheduledStartAt: at(50) },
          },
          { from: 110, silent: true, deleted: true },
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
      {
        id: 'pB3uGn5RkXa',
        changes: [{ from: 25, title: 'Morgott, a goodbye', broadcast: 'live', startedAt: at(25) }],
      },
    ],
  },
  {
    // Still live, with another game, when the evening is over.
    creator: 'nightowl',
    id: 'UCn1ghtOwlStaysUp_eeee00',
    videos: [
      {
        id: 'nO1vPj3DqZf',
        changes: [
          { from: 95, title: 'Radagon until sunrise', broadcast: 'live', startedAt: at(95) },
        ],
      },
    ],
  },
];

/** What is ours when the evening is over, and how it sells for its streamer. */
const OURS = [
  {
    ...{ id: 'cD3kAp6ShBm', game: 'horror', title: 'NightShift: the last door (fixed)' },
    sells: 'missing',
  },
  {
    ...{ id: 'mR1xNq7ZtLw', game: 'horror', title: 'NightShift, part 1 (all endings)' },
    sells: 'link',
  },
  { id: 'mR3dYb8GuJa', game: 'szr', title: 'SZR, a first look', sells: 'link' },
  { id: 'mR4eTw6KxSv', game: 'horror', title: 'NightShift: the attic', sells: 'missing' },
  { id: 'rR2nCd7LiEq', game: 'szr', title: 'Sand everywhere', sells: 'code' },
  { id: 'rR3bWs4OgPz', game: 'horror', title: 'NightShift final cut', sells: 'missing' },
  { id: 'rR4gFk9HtUp', game: 'horror', title: 'NightShift, the movie', sells: 'missing' },
];

/**
 * What came out without a link that sells for its streamer, and when: each has its text on their
 * dashboard within the hour (10.4). Not `rR1tMf2XyUh`, whose title does not say that it is about our
 * game, nor the Short, nor what has a link that only takes its time.
 */
const MISSED = [
  { id: 'cD1wEo5TfXc', published: 5 },
  { id: 'cD2zIu9RmVn', published: 15 },
  { id: 'cD3kAp6ShBm', published: 20 },
  { id: 'mR1xNq7ZtLw', published: 0 },
  { id: 'mR4eTw6KxSv', published: 35 },
  { id: 'pB1aZx5CvNt', published: 5 },
  { id: 'rR3bWs4OgPz', published: 55 },
  { id: 'rR4gFk9HtUp', published: 16 },
];

/** Of those, the one whose link comes with an edit. */
const MENDED = 'mR1xNq7ZtLw';

/** Who is live by then, and since when, or since when no longer. */
const LIVE = [
  { creator: 'creakydoor', live: false, since: at(65) },
  { creator: 'mossyrook', live: false, since: at(75) },
  { creator: 'nightowl', live: true, since: at(95) },
  { creator: 'riverrat', live: false, since: at(72) },
];
/** The stream that is on. */
const ON = 'nO1vPj3DqZf';

const MOSSYROOKS_PAGE = { gameSlug: null, code: null, handle: 'mossyrook', tag: null };

const VIDEOS = CHANNELS.flatMap(({ videos }) => videos);
const OTHER_IDS = VIDEOS.map(({ id }) => id).filter((id) => !OURS.some((ours) => ours.id === id));
/** The words of videos that are about something else, at one time or for good. */
const OTHER_WORDS = [
  ...['Malenia', 'my bio', 'Untitled 7', 'Oak door', 'Pine door'],
  ...['Radahn', 'Rennala', 'Morgott', 'Radagon'],
];
/** Of what a description says, and where its links lead, nothing stays either, ours included. */
const DESCRIBED = [SITE, SHORT_LINK, 'social.example', 'Tell them', 'Socials'];

// A whole evening, over and over: seconds each, and more on a busy machine.
describe('an evening on YouTube', { timeout: 60_000 }, () => {
  const db = useTestDatabase();
  let sql: postgres.Sql;
  let queue: JobQueue;
  let boss: PgBoss;
  let app: ApiServer;
  let youTube: YouTubeStandIn;
  let noticeJob: JobDefinition<{ eventId: string }>;
  let liveJob: JobDefinition<Record<string, never>>;
  let uploadJob: JobDefinition<Record<string, never>>;
  let linkJob: JobDefinition<Record<string, never>>;
  const creators = new Map<string, string>();
  /** Minutes into the evening. */
  let minute = 0;
  const clock = () => at(minute);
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
    await approveLinkEmails(db.sql);
    for (const { creator } of CHANNELS) {
      const email = `${creator}@example.test`;
      const [row] = await db.sql<{ id: string }[]>`
        WITH u AS (
          INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
        )
        INSERT INTO creators (user_id, handle) SELECT id, ${creator} FROM u RETURNING id
      `;
      creators.set(creator, row?.id ?? '');
      await db.sql`UPDATE creators SET created_at = ${at(-MONTH)} WHERE id = ${row?.id ?? ''}`;
      await db.sql`
        INSERT INTO creator_codes (creator_id, code, is_primary)
        VALUES (${row?.id ?? ''}, ${creator.toUpperCase()}, true)
      `;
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
    for (const { id } of CHANNELS) youTube.channels.set(id, {});
    const meter = youTubeMeter(sql, { log, most: YOUTUBE_MONITORING_UNITS, clock });
    const deps = { sql, youTube: youTubeApi({ ...youTube.settings, meter }), clock };
    liveJob = youTubeLiveJob(deps);
    uploadJob = uploadPollJob(deps);
    linkJob = linkCheckJob({
      ...{ ...deps, origin: SITE, ourHosts: ['streamerpay.example'] },
      // The send job does not run here: what waits stays to be seen.
      queue: { send: () => Promise.resolve('job') },
      // Its page does not say, as for visitors from Europe: the shape of the video does.
      opensAsShort: () => Promise.resolve(null),
      follow: (link) =>
        Promise.resolve(
          link !== SHORT_LINK
            ? { outcome: 'elsewhere', status: 200 }
            : minute < LINK_WORKS_FROM
              ? { outcome: 'unreachable', why: 'answer' }
              : { outcome: 'ours', url: `${SITE}/c/mossyrook`, link: MOSSYROOKS_PAGE },
        ),
    });
    noticeJob = youTubeNoticeJob({
      ...deps,
      again: async (payload, requestId, startAfterSeconds) => {
        const id = await enqueue(boss, noticeJob, payload, requestId, { startAfterSeconds });
        waiting.push({ id: id ?? '', at: minute + startAfterSeconds / 60 });
      },
    });
  });

  const holding = (words: readonly string[]) => tablesHolding(db.sql, words);

  /**
   * Plays the evening in an order that the seed decides. True when the quota was used up in the
   * middle of it, so that we may never have seen a stream while it was on.
   */
  async function replay(seed: number, afterEach?: () => Promise<void>): Promise<boolean> {
    const random = seeded(seed);
    const upTo = (minutes: number) => random() * minutes;
    const actions: { at: number; run: () => Promise<unknown> }[] = [];
    waiting = [];
    lines.length = 0;
    await db.sql`DELETE FROM pgboss.job`;
    await db.sql`DELETE FROM provider_events`;
    await db.sql`DELETE FROM videos`;
    await db.sql`DELETE FROM websub_subscriptions`;
    await db.sql`DELETE FROM live_status`;
    await db.sql`DELETE FROM youtube_quota`;
    await db.sql`DELETE FROM messages`;
    await forgetActivations(db.sql);
    for (const { creator, id: channelId } of CHANNELS) {
      const watched = { creatorId: creators.get(creator) ?? '', channelId, now: at(0) };
      await sql.begin((tx) => watchYouTubeChannel(tx, watched));
      const poll = at(upTo(120));
      await db.sql`
        UPDATE websub_subscriptions SET next_poll_at = ${poll} WHERE channel_id = ${channelId}
      `;
    }
    const addresses = new Map(
      (
        await db.sql<{ channel: string; address: string }[]>`
          SELECT channel_id AS channel, callback_id AS address FROM websub_subscriptions
        `
      ).map(({ channel, address }) => [channel, `/webhooks/youtube/${address}`]),
    );

    /** All that are there, as many together as in production. */
    const runJobs = async (): Promise<void> => {
      const { batch } = noticeJob;
      if (!batch) throw new Error('notices are not handled together');
      const jobs = await boss.fetch<JobEnvelope<{ eventId: string }>>(YOUTUBE_NOTICE_JOB, {
        batchSize: batch.size,
      });
      if (jobs.length === 0) return;
      const failures = await batch.handler(
        jobs.map(({ data: { requestId, payload } }) => ({
          ...{ payload, context: { requestId, log } as unknown as JobContext },
        })),
      );
      for (const [n, { id }] of jobs.entries()) {
        const failed = failures[n];
        if (!failed) {
          await boss.complete(YOUTUBE_NOTICE_JOB, id);
          continue;
        }
        log.error({ err: failed }, 'job failed');
        await boss.fail(YOUTUBE_NOTICE_JOB, id, failed as object);
        waiting.push({ id, at: minute + 1 });
      }
      return runJobs();
    };
    /** What runs by the clock. A run that fails is not tried again: the next one is near. */
    const runCron = async (job: typeof liveJob) => {
      const context = { requestId: 'cron', log } as unknown as JobContext;
      await job.handler({}, context).catch((error: unknown) => {
        log.error({ err: error }, 'job failed');
      });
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
          if (change.silent || (!hidden && change.privacy === 'unlisted')) continue;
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
    const step = async (at: number, told: boolean, run: (() => Promise<unknown>)[]) => {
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
      const calls = youTube.calls.length;
      await Promise.all(run.map((one) => one()));
      // When nobody has told us anything, nothing new can be stored.
      if (told || youTube.calls.length > calls) await afterEach?.();
    };

    minute = 0;
    /** The next minute the clock's jobs run at: hardly ever while everyone waits for the quota. */
    let tick = 0;
    const end = Number.isFinite(spent) ? QUOTA_DAY + 10 : OVER;
    while (actions.length > 0 || waiting.length > 0 || tick <= end) {
      const next = Math.min(tick, ...actions.map(({ at }) => at), ...waiting.map(({ at }) => at));
      // A notice waits for up to an hour, and longer if YouTube is out just then.
      if (next > QUOTA_DAY + 90) throw new Error('the evening does not end');
      // What falls within the same few seconds happens at once.
      const now = actions.filter(({ at }) => at <= next + 0.1);
      actions.splice(0, actions.length, ...actions.filter(({ at }) => at > next + 0.1));
      const due = waiting.filter(({ at }) => at <= next + 0.1).map(({ id }) => id);
      waiting = waiting.filter(({ at }) => at > next + 0.1);
      await db.sql`UPDATE pgboss.job SET start_after = now() WHERE id = ANY (${due}::uuid[])`;
      const runs = due.length > 0 ? [runJobs] : [];
      if (tick <= next + 0.1) {
        runs.push(() => runCron(liveJob));
        if (tick % 2 === 0) runs.push(() => runCron(linkJob));
        if (tick % 10 === 8) runs.push(() => runCron(uploadJob));
        tick += tick >= OVER && tick < QUOTA_DAY - 30 ? 30 : 1;
      }
      const told = now.length + due.length > 0;
      await step(next, told, [...now.map(({ run }) => run), ...runs]);
    }
    return Number.isFinite(spent);
  }

  it.each(Array.from({ length: 16 }, (_, seed) => seed))(
    'is detected right in any order, late or twice, and AT-38 holds (order %i)',
    async (seed) => {
      const cards = new Map<string, CardTimes>();
      const unseen = await replay(seed, () => noteCards(sql, cards, { now: clock(), minute }));
      const videos = await db.sql`
        SELECT v.platform_video_id AS id, g.slug AS game, v.title,
               CASE WHEN v.link_status IN ('ok', 'fixed') THEN 'link'
                    WHEN v.code_in_text THEN 'code' ELSE v.link_status END AS sells
        FROM videos v LEFT JOIN games g ON g.id = v.game_id ORDER BY v.platform_video_id
      `;
      expect([...videos]).toEqual(OURS);
      // What is still missing has its card, and what was fixed, renamed or taken down has not.
      const up = [...cards].filter(([, { to }]) => to === undefined).map(([id]) => id);
      const missing = OURS.filter(({ sells }) => sells === 'missing').map(({ id }) => id);
      expect(up.sort()).toEqual(missing);
      if (!unseen) {
        expect([...cards.keys()].sort()).toEqual(MISSED.map(({ id }) => id));
        for (const { id, published } of MISSED) {
          expect(cards.get(id)?.from).toBeGreaterThanOrEqual(published);
          expect(cards.get(id)?.from).toBeLessThanOrEqual(published + 60);
        }
      }
      // An email about a card is offered once nobody looks for its link every few minutes any more,
      // and an edit that puts the link there stops it while it waits.
      const emails = await linkEmails(db.sql, cards);
      const minutes = (then: Date) => (then.getTime() - EVENING) / MINUTE;
      for (const { about, offered, stopped } of emails) {
        const { from = Number.NaN, to = Infinity } = cards.get(about ?? '') ?? {};
        expect(minutes(offered)).toBeGreaterThan(from + 34);
        expect(minutes(offered)).toBeLessThanOrEqual(to);
        if (about === MENDED) expect(minutes(stopped ?? at(0))).toBeCloseTo(to, 2);
        else expect(stopped).toBeNull();
      }
      // Whoever did something in between, such as becoming active, may well have none.
      if (!unseen) expect(emails.map(({ about }) => about)).toContain('rR4gFk9HtUp');
      // Not who only has their code in the words, or a link that sells for somebody else.
      expect(await activations(db.sql)).toEqual([
        { who: 'mossyrook', since: expect.any(Date), source: 'link_check' },
      ]);
      const [first] = await activations(db.sql);
      expect(first?.since.getTime()).toBeGreaterThanOrEqual(at(LINK_WORKS_FROM).getTime());
      const live = await db.sql<typeof LIVE>`
        SELECT c.handle AS creator, l.is_live AS live, l.since
        FROM live_status l JOIN creators c ON c.id = l.creator_id ORDER BY c.handle
      `;
      expect(live.map((one) => (unseen ? { ...one, since: null } : one))).toEqual(
        LIVE.map((one) => (unseen ? { ...one, since: null } : one)),
      );

      // AT-38: of the other videos nothing is left in any table, the queue's among them, but which
      // one is on.
      const over = OTHER_IDS.filter((id) => id !== ON);
      expect(await holding([...OTHER_WORDS, ...over, ...DESCRIBED])).toEqual([]);
      expect(await holding([ON])).toEqual(['public.youtube_broadcasts']);
      const [followed] = await db.sql`SELECT count(*)::int AS n FROM youtube_broadcasts`;
      expect(followed).toEqual({ n: 1 });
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
    const [video, stream, ours] = ['mR2vHk4PsQe', 'cD5xQb7NrYh', 'NightShift, part 1'];
    const seen: Record<string, Set<string>> = {};
    await replay(1_001, async () => {
      steps += 1;
      const words = [...OTHER_WORDS, ...DESCRIBED, video, stream, ours];
      const found = await tablesByWord(db.sql, words);
      for (const [word, tables] of found) {
        for (const table of tables) (seen[word] ??= new Set()).add(table);
      }
    });
    expect(steps).toBeGreaterThan(100);
    // Not one of the words of the others, though the same search does find what is ours. Until it
    // has been looked up, which video a notice is about is known, and which one is on, while it is.
    expect(seen).toEqual({
      [video]: new Set(['public.provider_events']),
      [stream]: new Set(['public.provider_events', 'public.youtube_broadcasts']),
      [ours]: new Set(['public.videos']),
    });
    // Never a search, which costs a hundred times as much.
    const resources = new Set(youTube.calls.map((call) => call.split('.')[0]));
    expect([...resources].sort()).toEqual(['channels', 'playlistItems', 'videos']);

    const logged = lines.join('');
    expect(logged).toContain('handled a YouTube notice');
    expect(logged).toContain('looked at the links under videos');
    const titles = VIDEOS.flatMap(({ changes }) =>
      changes.flatMap((change) => ('title' in change && change.title ? [change.title] : [])),
    );
    const everyone = [...VIDEOS, ...CHANNELS].map(({ id }) => id);
    for (const word of [...OTHER_WORDS, ...DESCRIBED, ...titles, ...everyone, 'NightShift']) {
      expect(logged).not.toContain(word);
    }
  });
});
