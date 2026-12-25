import { Writable } from 'node:stream';

import {
  createAlerter,
  migrate,
  recordVideo,
  watchYouTubeChannel,
  youTubeMeter,
  type Incident,
} from '@sp/db';
import { createLogger } from '@sp/domain';
import { youTubeApi } from '@sp/integrations';
import { YouTubeStandIn, type HostedVideo } from '@sp/integrations/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { JobContext } from './jobs';
import { seeded } from './replay';
import { PERIODS, removeExpired } from './retention';
import { refreshYouTube, YOUTUBE_REFRESH_ALERT, youTubeRefreshJob } from './youtube-refresh';

const NOW = new Date('2026-12-24T18:23:00Z');
const days = (n: number) => new Date(NOW.getTime() + n * 86_400_000);
const channel = (n: number) => `UC${String(n).padStart(22, 'r')}`;
const videoId = (n: number) => `v${String(n).padStart(10, '0')}`;

describe('refreshing what YouTube told us (plan 10.2)', () => {
  const db = useTestDatabase();
  let sql: postgres.Sql;
  let youTube: YouTubeStandIn;
  let now: Date;
  let creatorId: string;
  const told: Incident[] = [];
  const lines: string[] = [];
  const log = createLogger(
    { level: 'debug' },
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(chunk.toString());
        done();
      },
    }),
  );

  beforeAll(async () => {
    await migrate(db.url);
    sql = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    await db.sql`UPDATE games SET stream_names = ARRAY['NightShift'] WHERE slug = 'horror'`;
    const [creator] = await db.sql<{ id: string }[]>`
      WITH u AS (
        INSERT INTO users (email, email_normalized) VALUES ('fresh@example.test', 'fresh@example.test')
        RETURNING id
      )
      INSERT INTO creators (user_id, handle) SELECT id, 'fresh' FROM u RETURNING id
    `;
    creatorId = creator?.id ?? '';
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });
  beforeEach(async () => {
    for (const table of ['videos', 'youtube_broadcasts', 'websub_subscriptions', 'channels']) {
      await db.sql`DELETE FROM ${db.sql(table)}`;
    }
    youTube = new YouTubeStandIn();
    now = NOW;
    lines.length = 0;
    await db.sql`DELETE FROM alert_incidents`;
    told.length = 0;
  });

  const client = () => youTubeApi(youTube.settings);
  /** Proves channel `n` at `at`, and has YouTube know it. */
  const prove = async (n: number, at: Date) => {
    await sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, verified_via,
                            verified_at)
      VALUES (${creatorId}, 'youtube', ${channel(n)}, 'MossyRook', 'description_code', ${at})
    `;
    const watched = { creatorId, channelId: channel(n), now: at };
    await sql.begin((tx) => watchYouTubeChannel(tx, watched));
    youTube.channels.set(channel(n), {});
  };
  /** Puts video `n` of channel 1 on record as looked up at `at`, and on YouTube. */
  const see = async (n: number, at: Date, given: Partial<HostedVideo> = {}) => {
    const hosted = { channelId: channel(1), title: `NightShift, part ${n}`, ...given };
    youTube.videos.set(videoId(n), hosted);
    const [video] = await client().videos([videoId(n)]);
    if (!video) throw new Error('the stand-in does not show it');
    expect(await recordVideo(sql, video, at)).toBe('ours');
    youTube.calls.length = 0;
  };
  const refresh = (at = NOW) => {
    now = at;
    youTube.calls.length = 0;
    return refreshYouTube({ sql, youTube: client(), clock: () => now });
  };
  const run = async (youTubeClient = client()) => {
    const clock = () => now;
    const alerter = createAlerter(
      sql,
      (incident) => {
        told.push(incident);
        return Promise.resolve();
      },
      { clock },
    );
    const job = youTubeRefreshJob({ sql, youTube: youTubeClient, alerter, clock });
    await job.handler({}, { log } as unknown as JobContext);
  };
  const channels = async () => {
    const rows = await db.sql`
      SELECT platform_channel_id AS id, display_name AS name, avatar_url AS picture,
             refreshed_at AS told, followers
      FROM channels ORDER BY platform_channel_id
    `;
    return [...rows];
  };
  const videos = async () => {
    const rows = await db.sql`
      SELECT platform_video_id AS id, title, refreshed_at AS told FROM videos
      ORDER BY platform_video_id
    `;
    return [...rows];
  };
  const NOTHING = {
    ...{ channels: 0, channelsNotShown: 0, videos: 0, videosGone: 0 },
    ...{ unanswered: 0, late: 0, lastError: null },
  };

  it('asks again about what is 20 days old, fifty at a time, and about nothing else', async () => {
    await prove(1, days(-21));
    await prove(2, days(-19));
    for (let n = 1; n <= 51; n += 1) await see(n, days(-20 - n / 100));
    await see(52, days(-19));
    const face = { title: 'Mossy TV', avatarUrl: '//yt3.ggpht.com/new=s240', subscribers: 1240 };
    youTube.channels.set(channel(1), face);
    youTube.videos.set(videoId(3), { channelId: channel(1), title: 'NightShift, the end' });

    expect(await refresh()).toEqual({ ...NOTHING, channels: 1, videos: 51 });
    expect(youTube.calls).toEqual([
      `channels.list ${channel(1)}`,
      expect.stringMatching(/^videos\.list (v\d{10},){49}v\d{10}$/),
      `videos.list ${videoId(1)}`,
    ]);
    expect(await channels()).toEqual([
      {
        ...{ id: channel(1), name: 'Mossy TV', picture: 'https://yt3.ggpht.com/new=s240' },
        ...{ told: NOW, followers: 1240 },
      },
      { id: channel(2), name: 'MossyRook', picture: null, told: null, followers: null },
    ]);
    const kept = await videos();
    expect(kept).toHaveLength(52);
    expect(kept[2]).toEqual({ id: videoId(3), title: 'NightShift, the end', told: NOW });
    expect(kept[51]?.told).toEqual(days(-19));
    // All of it is young again.
    expect(await refresh()).toEqual(NOTHING);
    expect(youTube.calls).toEqual([]);
  });

  it('forgets a video that is gone, private or about another game now', async () => {
    await prove(1, days(-1));
    for (const n of [1, 2, 3, 4]) await see(n, days(-21));
    youTube.videos.delete(videoId(1));
    youTube.videos.set(videoId(2), { channelId: channel(1), privacy: 'private' });
    youTube.videos.set(videoId(3), { channelId: channel(1), title: 'Malenia, attempt 41' });
    expect(await refresh()).toEqual({ ...NOTHING, videos: 2, videosGone: 2 });
    expect(await videos()).toEqual([{ id: videoId(4), title: 'NightShift, part 4', told: NOW }]);
  });

  it('keeps a channel YouTube does not show until its time is over, and asks at each run', async () => {
    await prove(1, days(-21));
    youTube.channels.clear();
    expect(await refresh()).toEqual({ ...NOTHING, channelsNotShown: 1 });
    expect(await refresh(days(1))).toEqual({ ...NOTHING, channelsNotShown: 1 });
    expect(await channels()).toHaveLength(1);
    // It had been taken down by mistake.
    youTube.channels.set(channel(1), { title: 'Back again' });
    expect(await refresh(days(2))).toEqual({ ...NOTHING, channels: 1 });
    expect(await channels()).toMatchObject([{ name: 'Back again', told: days(2) }]);
  });

  it('waits while YouTube does not answer or its quota is used up, and loses nothing', async () => {
    await prove(1, days(-21));
    await see(1, days(-21));
    const unanswered = { ...NOTHING, unanswered: 2 };
    youTube.fail(500, 2);
    const down = 'YouTube did not answer the video lookup';
    expect(await refresh()).toEqual({ ...unanswered, lastError: down });
    youTube.fail(new Error('ECONNRESET'), 2);
    expect((await refresh()).lastError).toContain('could not be reached');
    youTube.fail('quotaExceeded', 2);
    expect(await refresh()).toEqual({ ...unanswered, lastError: down });
    // Our own count holds a call back before it is made.
    const meter = youTubeMeter(sql, { log, most: 1, clock: () => now });
    expect(await meter.spend('videos.list', 1)).toBe(true);
    youTube.calls.length = 0;
    await run(youTubeApi({ ...youTube.settings, meter }));
    expect(youTube.calls).toEqual([]);
    expect(lines.at(-1)).toContain('"unanswered":2,"late":0,"lastError":"our share of');
    expect(await channels()).toHaveLength(1);
    expect(await videos()).toHaveLength(1);

    // The log has numbers only, and a run with nothing to do says nothing.
    await run();
    expect(lines.at(-1)).toContain('"channels":1,"channelsNotShown":0,"videos":1');
    expect(lines.join('')).not.toMatch(/UCr|v00|Mossy|NightShift/);
    lines.length = 0;
    await run();
    expect(lines).toEqual([]);
    expect(told).toEqual([]);
  });

  it('goes on to the others when it is not answered about some', async () => {
    await prove(1, days(-1));
    for (let n = 1; n <= 101; n += 1) await see(n, days(-21));
    youTube.fail(500);
    expect(await refresh()).toMatchObject({ videos: 51, unanswered: 50, late: 0 });
    expect(await refresh()).toMatchObject({ videos: 50, unanswered: 0 });
  });

  it('tells the founders once, some days before what we have must be deleted', async () => {
    await prove(1, days(-24.9));
    await see(1, days(-25.1));
    youTube.fail(500, 2);
    await run();
    now = days(1 / 24);
    youTube.fail(500, 2);
    await run();
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({
      key: YOUTUBE_REFRESH_ALERT,
      detail: {
        ...{ olderThanDays: 25, channelsAndVideos: 1 },
        lastError: 'YouTube did not answer the video lookup',
      },
    });
    await run();
    const [incident] = await db.sql`SELECT cleared_at AS over FROM alert_incidents`;
    expect(incident).toEqual({ over: now });
    // One that YouTube does not show is nothing to alert anyone about.
    youTube.channels.clear();
    now = days(26);
    await run();
    expect(told).toHaveLength(1);
  });

  it('fails when what YouTube said could not be put down', async () => {
    await prove(1, days(-21));
    await see(1, days(-21));
    await db.sql`REVOKE UPDATE ON channels FROM sp_app`;
    try {
      await expect(run()).rejects.toThrow(/permission denied/);
    } finally {
      await db.sql`GRANT UPDATE ON channels TO sp_app`;
    }
    // The videos were not kept from being refreshed.
    expect((await videos())[0]?.told).toEqual(NOW);
  });

  it(
    'with the retention job, never leaves anything older than 30 days',
    { timeout: 60_000 },
    async () => {
      const random = seeded(23);
      await prove(1, NOW);
      for (let n = 1; n <= 6; n += 1) await see(n, days(n / 5));
      /** YouTube does not answer from the first of these days until the second. */
      const outages = [
        [10, 12],
        [19, 27.5],
        [60, 71],
        [80, 130],
      ] as const;
      const oldest = async () => {
        const [row] = await db.sql<{ at: Date | null; channels: number; videos: number }[]>`
        SELECT least((SELECT min(coalesce(refreshed_at, verified_at)) FROM channels),
                     (SELECT min(refreshed_at) FROM videos)) AS at,
               (SELECT count(*)::int FROM channels) AS channels,
               (SELECT count(*)::int FROM videos) AS videos
      `;
        return row;
      };
      const periods = PERIODS.filter(({ what }) => what.startsWith('YouTube'));
      expect(periods).toHaveLength(2);
      let lost: number | null = null;
      // Runs some hours apart, in either order.
      for (let day = 2; day < 110; day += 0.1 + random() * 0.4) {
        now = days(day);
        const out = outages.some(([from, until]) => day >= from && day < until);
        if (out) youTube.fail(503, 5);
        const jobs = [() => run(), () => removeExpired(sql, { periods, clock: () => now })];
        for (const job of random() < 0.5 ? jobs : jobs.reverse()) await job();
        youTube.recover();
        const kept = await oldest();
        if (kept?.at) expect((now.getTime() - kept.at.getTime()) / 86_400_000).toBeLessThan(30);
        if (kept?.channels === 0) lost ??= day;
        // Nothing is lost while there was a day to refresh it.
        if (lost === null) expect(kept).toMatchObject({ channels: 1, videos: 6 });
      }
      // It was last told on day 71, when YouTube answered again.
      expect(lost).toBeGreaterThan(99);
      expect(lost).toBeLessThan(100);
      // Once before it was lost, and once when the second outage went on for so long.
      expect(told.map(({ openedAt }) => Math.floor((+openedAt - +NOW) / 86_400_000))).toEqual([
        ...[25, 96],
      ]);
    },
  );
});
