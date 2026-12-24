import { Writable } from 'node:stream';

import { migrate, storeProviderEvent, watchYouTubeChannel } from '@sp/db';
import { createLogger } from '@sp/domain';
import { youTubeApi, type NoticedVideo } from '@sp/integrations';
import {
  FIXTURE_YOUTUBE_CHANNEL,
  YouTubeStandIn,
  type HostedVideo,
} from '@sp/integrations/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { JobContext } from './jobs';
import { youTubeNoticeJob, youTubeNoticePruneJob } from './youtube-notices';

const CHANNEL = FIXTURE_YOUTUBE_CHANNEL.id;
const NOW = new Date('2026-12-24T18:05:00Z');
const VIDEO = 'k3Vq9ZtLw2M';

describe('handling YouTube’s notices (plan 10.2, 10.6)', () => {
  const db = useTestDatabase();
  let sql: postgres.Sql;
  let youTube: YouTubeStandIn;
  let now: Date;
  let waits: { eventId: string; requestId: string; seconds: number }[];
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
    await db.sql`DELETE FROM provider_events`;
    youTube = new YouTubeStandIn();
    now = NOW;
    waits = [];
    lines.length = 0;
  });

  const later = (minutes: number) => {
    now = new Date(now.getTime() + minutes * 60_000);
  };
  const host = (video: Partial<HostedVideo> = {}, id = VIDEO) =>
    youTube.videos.set(id, { channelId: CHANNEL, title: 'NightShift, part 1', ...video });
  const videos = async () => {
    const rows = await db.sql<{ id: string; title: string }[]>`
      SELECT platform_video_id AS id, title FROM videos ORDER BY platform_video_id
    `;
    return rows.map(({ id, title }) => [id, title]);
  };
  let stored = 0;
  /** Stores a notice as the api does, and gives its ID. */
  const store = async (...noticed: (string | NoticedVideo)[]) => {
    stored += 1;
    const eventId = `notice-${stored}`;
    const named = noticed.map((one) =>
      typeof one === 'string' ? { videoId: one, gone: false } : one,
    );
    const payload = { channelId: CHANNEL, videos: named };
    await storeProviderEvent(sql, {
      ...{ provider: 'youtube', eventId, type: 'notice', payload, now },
    });
    return eventId;
  };
  const run = async (eventId: string) => {
    const job = youTubeNoticeJob({
      sql,
      youTube: youTubeApi(youTube.settings),
      clock: () => now,
      again: async (payload, requestId, seconds) => {
        waits.push({ ...payload, requestId, seconds });
      },
    });
    const context = { requestId: 'req-youtube-1', log } as unknown as JobContext;
    await job.handler({ eventId }, context);
  };
  const eventOf = async (eventId: string) => {
    const [event] = await db.sql<{ payload: object; done: boolean }[]>`
      SELECT payload, processed_at IS NOT NULL AS done FROM provider_events
      WHERE event_id = ${eventId}
    `;
    return event;
  };
  const HANDLED = { payload: {}, done: true };

  it('puts one of our videos on record with one call, and forgets the notice', async () => {
    host();
    const eventId = await store(VIDEO);
    await run(eventId);
    expect(youTube.calls).toEqual([`videos.list ${VIDEO}`]);
    expect(await videos()).toEqual([[VIDEO, 'NightShift, part 1']]);
    expect(await eventOf(eventId)).toEqual(HANDLED);
    // The queue may give a job twice.
    await run(eventId);
    expect(youTube.calls).toHaveLength(1);
  });

  it('leaves nothing of a video about something else, its ID included', async () => {
    host({ title: 'Malenia, attempt 41' });
    const eventId = await store(VIDEO);
    await run(eventId);
    expect(await videos()).toEqual([]);
    expect(await eventOf(eventId)).toEqual(HANDLED);
    expect(lines.join('')).toContain('"other":1');
    for (const word of [VIDEO, 'Malenia', CHANNEL]) expect(lines.join('')).not.toContain(word);
  });

  it('follows a video that is edited, and one that is unlisted, made private or deleted', async () => {
    host();
    await run(await store(VIDEO));
    host({ title: 'NightShift: the ending' });
    await run(await store(VIDEO));
    expect(await videos()).toEqual([[VIDEO, 'NightShift: the ending']]);
    for (const hide of [
      () => host({ privacy: 'unlisted' }),
      () => host({ privacy: 'private' }),
      () => youTube.videos.delete(VIDEO),
    ]) {
      host();
      await run(await store(VIDEO));
      expect(await videos()).toHaveLength(1);
      hide();
      await run(await store({ videoId: VIDEO, gone: true }));
      expect(await videos()).toEqual([]);
    }
    expect(waits).toEqual([]);
  });

  it('has the links under a video looked at again after an edit', async () => {
    const links = async () => {
      const [row] = await db.sql`
        SELECT links_due_at AS due, links_looks AS looks FROM videos
        WHERE platform_video_id = ${VIDEO}
      `;
      return row;
    };
    host();
    await run(await store(VIDEO));
    expect(await links()).toEqual({ due: NOW, looks: 0 });
    await db.sql`UPDATE videos SET links_due_at = now() + interval '20 days', links_looks = 4`;
    host({ description: 'Get it: https://streamerpay.example/c/mossyrook' });
    later(30);
    await run(await store(VIDEO));
    expect(await links()).toEqual({ due: now, looks: 0 });
  });

  it('asks nothing about a video that is gone and never was ours', async () => {
    const eventId = await store({ videoId: VIDEO, gone: true });
    await run(eventId);
    expect(youTube.calls).toEqual([]);
    expect(await eventOf(eventId)).toEqual(HANDLED);
  });

  it('believes YouTube, not the notice, when an old one says that a video is gone', async () => {
    host();
    await run(await store(VIDEO));
    await run(await store({ videoId: VIDEO, gone: true }));
    expect(await videos()).toHaveLength(1);
  });

  it('looks again before a video YouTube does not show yet counts as gone', async () => {
    const eventId = await store(VIDEO);
    await run(eventId);
    expect(waits).toEqual([{ eventId, requestId: 'req-youtube-1', seconds: 180 }]);
    expect(await eventOf(eventId)).toMatchObject({ done: false });
    later(3);
    host();
    await run(eventId);
    expect(await videos()).toHaveLength(1);

    // One that never comes is looked for twice, not for ever.
    const gone = await store('g0neG0neG0n');
    await run(gone);
    later(3);
    await run(gone);
    expect(waits).toHaveLength(2);
    expect(await eventOf(gone)).toEqual(HANDLED);
  });

  it('takes no video of a channel we do not watch, whatever a notice says', async () => {
    host({ channelId: 'UCs0me0nesE1sesChanne1_b' });
    const eventId = await store(VIDEO);
    await run(eventId);
    expect(await videos()).toEqual([]);
    expect(await eventOf(eventId)).toEqual(HANDLED);
  });

  it('looks up the videos of one notice together', async () => {
    const ids = ['aaaaaaaaaa1', 'aaaaaaaaaa2', 'aaaaaaaaaa3'];
    host({}, ids[0]);
    host({ title: 'Malenia' }, ids[1]);
    host({ title: 'NightShift, part 2' }, ids[2]);
    await run(await store(...ids));
    expect(youTube.calls).toEqual([`videos.list ${ids.join(',')}`]);
    expect((await videos()).map(([id]) => id)).toEqual([ids[0], ids[2]]);
  });

  it('asks again every hour while the day’s quota is used up', async () => {
    host();
    const eventId = await store(VIDEO);
    youTube.fail('quotaExceeded', 2);
    await run(eventId);
    later(60);
    await run(eventId);
    const waited = { eventId, requestId: 'req-youtube-1', seconds: 3600 };
    expect(waits).toEqual([waited, waited]);
    expect(await eventOf(eventId)).toMatchObject({ done: false });
    later(60);
    await run(eventId);
    expect(await videos()).toHaveLength(1);
    expect(await eventOf(eventId)).toEqual(HANDLED);
  });

  it('says that a streamer is live, of whatever game, and when a deletion ends that', async () => {
    const live = async () => {
      const [row] = await db.sql<{ is_live: boolean }[]>`SELECT is_live FROM live_status`;
      return row?.is_live;
    };
    host({ title: 'Malenia, attempt 41', broadcast: 'live', startedAt: NOW });
    await run(await store(VIDEO));
    expect(await live()).toBe(true);
    expect(await videos()).toEqual([]);
    // The stream is deleted while it is on: it was not ours, but we do know of it.
    youTube.videos.delete(VIDEO);
    await run(await store({ videoId: VIDEO, gone: true }));
    expect(await live()).toBe(false);
    expect(youTube.calls).toHaveLength(2);
  });

  it('fails, to be tried again, when YouTube does not answer, and names no video in doing so', async () => {
    host();
    const eventId = await store(VIDEO);
    for (const how of [503, 'rateLimitExceeded', new TypeError('fetch failed')]) {
      youTube.fail(how);
      const error = await run(eventId).catch((thrown: unknown) => thrown);
      expect(error).toMatchObject({ name: 'YouTubeApiError' });
      expect(JSON.stringify([String(error), error])).not.toContain(VIDEO);
      expect(await eventOf(eventId)).toMatchObject({ done: false });
    }
    await run(eventId);
    expect(await videos()).toHaveLength(1);
  });

  it('does nothing about a channel that is no longer watched', async () => {
    host();
    const eventId = await store(VIDEO);
    await db.sql`UPDATE websub_subscriptions SET wanted = false`;
    await run(eventId);
    await db.sql`UPDATE websub_subscriptions SET wanted = true`;
    expect(youTube.calls).toEqual([]);
    expect(await videos()).toEqual([]);
    expect(await eventOf(eventId)).toEqual(HANDLED);
  });

  it('passes over an event that is not there, or that nobody can read', async () => {
    await run('no-such-notice');
    await storeProviderEvent(sql, {
      ...{ provider: 'youtube', eventId: 'odd', type: 'notice', payload: { x: 1 }, now },
    });
    await run('odd');
    expect(await eventOf('odd')).toEqual(HANDLED);
    expect(youTube.calls).toEqual([]);
  });

  it('deletes notices after three days, handled or not', async () => {
    const [old, waiting] = [await store(VIDEO), await store(VIDEO)];
    host();
    await run(old);
    later(72 * 60 + 1);
    const fresh = await store(VIDEO);
    await youTubeNoticePruneJob(sql, () => now).handler({}, { log } as unknown as JobContext);
    expect(await eventOf(old)).toBeUndefined();
    expect(await eventOf(waiting)).toBeUndefined();
    expect(await eventOf(fresh)).toBeDefined();
    expect(lines.at(-1)).toContain('"deleted":2,"unhandled":1');
  });
});
