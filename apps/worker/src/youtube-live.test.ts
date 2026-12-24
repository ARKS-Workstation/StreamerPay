import { Writable } from 'node:stream';

import { migrate, recordVideo, watchYouTubeChannel } from '@sp/db';
import { createLogger } from '@sp/domain';
import { youTubeApi } from '@sp/integrations';
import {
  FIXTURE_YOUTUBE_CHANNEL,
  YouTubeStandIn,
  type HostedVideo,
} from '@sp/integrations/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { JobContext } from './jobs';
import { youTubeLiveJob } from './youtube-live';

const CHANNEL = FIXTURE_YOUTUBE_CHANNEL.id;
const NOW = new Date('2026-12-24T18:00:00Z');
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
const VIDEO = 'k3Vq9ZtLw2M';

describe('looking again at the streams on YouTube (plan 10.2)', () => {
  const db = useTestDatabase();
  let sql: postgres.Sql;
  let youTube: YouTubeStandIn;
  let now: Date;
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
        INSERT INTO users (email, email_normalized)
        VALUES ('mossyrook@example.test', 'mossyrook@example.test') RETURNING id
      )
      INSERT INTO creators (user_id, handle) SELECT id, 'mossyrook' FROM u RETURNING id
    `;
    const watched = { creatorId: creator?.id ?? '', channelId: CHANNEL, now: NOW };
    await sql.begin((tx) => watchYouTubeChannel(tx, watched));
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });
  beforeEach(async () => {
    await db.sql`DELETE FROM videos`;
    await db.sql`DELETE FROM youtube_broadcasts`;
    await db.sql`DELETE FROM live_status`;
    youTube = new YouTubeStandIn();
    now = NOW;
    lines.length = 0;
  });

  const host = (video: Partial<HostedVideo>, id = VIDEO) =>
    youTube.videos.set(id, { channelId: CHANNEL, title: 'Malenia, attempt 41', ...video });
  /** Runs the job at this minute, as it does at every one, and says how often it asked YouTube. */
  const run = async (minute: number) => {
    now = minutes(minute);
    const before = youTube.calls.length;
    const job = youTubeLiveJob({ sql, youTube: youTubeApi(youTube.settings), clock: () => now });
    await job.handler({}, { log } as unknown as JobContext);
    return youTube.calls.length - before;
  };
  /** What a notice brought to light, at this minute. */
  const found = async (minute: number) => {
    const at = minutes(minute);
    for (const video of await youTubeApi(youTube.settings).videos([...youTube.videos.keys()])) {
      await recordVideo(sql, video, at);
    }
    youTube.calls.length = 0;
  };
  const live = async () => {
    const [row] = await db.sql<{ is_live: boolean; since: Date }[]>`
      SELECT is_live, since FROM live_status
    `;
    return row && [row.is_live, row.since];
  };

  it('asks about one that is on every five minutes until it has ended, and then no more', async () => {
    host({ broadcast: 'live', startedAt: minutes(-2) });
    await found(0);
    expect(await live()).toEqual([true, minutes(-2)]);
    const asked: number[] = [];
    for (let minute = 1; minute <= 40; minute += 1) {
      if (minute === 22) {
        host({ startedAt: minutes(-2), endedAt: minutes(22), duration: 'PT24M' });
      }
      if ((await run(minute)) > 0) asked.push(minute);
    }
    expect(asked).toEqual([5, 10, 15, 20, 25]);
    expect(await live()).toEqual([false, minutes(22)]);
    expect(await db.sql`SELECT 1 FROM youtube_broadcasts`).toHaveLength(0);
    // It was not about a game of ours: nothing of it is anywhere, the log included.
    expect(await db.sql`SELECT 1 FROM videos`).toHaveLength(0);
    expect(lines).toHaveLength(5);
    for (const word of [VIDEO, CHANNEL, 'Malenia']) expect(lines.join('')).not.toContain(word);
    expect(JSON.parse(lines.at(-1) ?? '{}')).toMatchObject({ live: 0, over: 1 });
  });

  it('makes five minutes of five minutes, though one run starts a second after the other', async () => {
    host({ broadcast: 'live', startedAt: NOW });
    await found(0.02);
    expect(await run(5)).toBe(1);
    expect(await run(9)).toBe(0);
    expect(await run(9.99)).toBe(1);
  });

  it('asks once an hour about a waiting room, and sees when it opens after all', async () => {
    host({ broadcast: 'upcoming', scheduledStartAt: minutes(-600) });
    await found(0);
    const asked: number[] = [];
    for (let minute = 1; minute <= 180; minute += 1) {
      if (minute === 130) host({ broadcast: 'live', startedAt: minutes(130) });
      if ((await run(minute)) > 0) asked.push(minute);
    }
    expect(asked.slice(0, 5)).toEqual([60, 120, 180]);
    expect(await live()).toEqual([true, minutes(130)]);
    expect(await run(185)).toBe(1);
  });

  it('keeps a streamer live through one answer without their stream, and not through two', async () => {
    host({ broadcast: 'live', startedAt: NOW });
    await found(0);
    youTube.videos.clear();
    await run(5);
    expect(await live()).toEqual([true, NOW]);
    host({ broadcast: 'live', startedAt: NOW });
    await run(10);
    youTube.videos.clear();
    await run(15);
    await run(20);
    expect(await live()).toEqual([false, minutes(20)]);
    expect(await run(25)).toBe(0);
  });

  it('keeps a stream of ours on record when it is over, with how long it was', async () => {
    host({ title: 'NightShift, live', broadcast: 'live', startedAt: NOW, duration: 'P0D' });
    await found(0);
    host({ title: 'NightShift, the whole night', startedAt: NOW, endedAt: minutes(4) });
    await run(5);
    const videos = await db.sql`SELECT title, duration_seconds FROM videos`;
    expect(videos).toEqual([{ title: 'NightShift, the whole night', duration_seconds: 724 }]);
  });

  it('asks about fifty at once, and no more than a call takes', async () => {
    for (let i = 0; i < 60; i += 1) {
      host({ broadcast: 'live', startedAt: NOW }, `v${String(i).padStart(10, 'x')}`);
    }
    await found(0);
    expect(await run(5)).toBe(2);
    expect(await run(6)).toBe(0);
  });

  it('changes nothing when YouTube does not answer, and fails only when that lasts', async () => {
    host({ broadcast: 'live', startedAt: NOW });
    await found(0);
    for (const how of [503, 'quotaExceeded', new TypeError('fetch failed')]) {
      youTube.fail(how);
      expect(await run(6)).toBe(1);
      expect(await live()).toEqual([true, NOW]);
      expect(lines.at(-1)).toContain('YouTube did not say which streams are on');
    }
    // Due at 5 minutes, it has waited for more than fifteen by now.
    youTube.fail(503);
    await expect(run(21)).rejects.toMatchObject({ name: 'YouTubeApiError' });
    // Without quota there is nothing to be told but that.
    youTube.fail('quotaExceeded');
    await run(21);
    await run(22);
    expect(lines.at(-1)).toContain('"live":1');
  });
});
