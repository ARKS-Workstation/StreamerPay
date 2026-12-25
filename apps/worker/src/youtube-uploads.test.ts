import { Writable } from 'node:stream';

import { migrate, watchYouTubeChannel } from '@sp/db';
import { createLogger } from '@sp/domain';
import { youTubeApi } from '@sp/integrations';
import { YouTubeStandIn, type HostedVideo } from '@sp/integrations/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { JobContext } from './jobs';
import { pollUploads, uploadPollJob } from './youtube-uploads';

const NOW = new Date('2026-12-24T18:08:00Z');
const hours = (n: number) => new Date(NOW.getTime() + n * 3_600_000);
const channel = (n: number) => `UC${String(n).padStart(22, 'c')}`;
const playlist = (n: number) => `UU${String(n).padStart(22, 'c')}`;

describe('the daily look at the uploads (plan 10.2, 10.6)', () => {
  const db = useTestDatabase();
  let sql: postgres.Sql;
  let youTube: YouTubeStandIn;
  let now: Date;
  let made = 0;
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
      max: 6,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });
  beforeEach(async () => {
    await db.sql`DELETE FROM videos`;
    await db.sql`DELETE FROM websub_subscriptions`;
    await db.sql`UPDATE games SET stream_names = ARRAY['NightShift'] WHERE slug = 'horror'`;
    await db.sql`UPDATE games SET stream_names = '{}' WHERE slug <> 'horror'`;
    youTube = new YouTubeStandIn();
    now = NOW;
    lines.length = 0;
  });

  /** Watches the channels with these numbers, and has YouTube know them. */
  const watch = async (...numbers: number[]) => {
    for (const n of numbers) {
      made += 1;
      const email = `uploads${made}@example.test`;
      const [creator] = await db.sql<{ id: string }[]>`
        WITH u AS (
          INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
        )
        INSERT INTO creators (user_id, handle) SELECT id, ${`uploads_${made}`} FROM u RETURNING id
      `;
      const watched = { creatorId: creator?.id ?? '', channelId: channel(n), now: NOW };
      await sql.begin((tx) => watchYouTubeChannel(tx, watched));
      youTube.channels.set(channel(n), {});
    }
  };
  const host = (id: string, video: Partial<HostedVideo> & { on?: number } = {}) => {
    const { on = 1, ...given } = video;
    const about = { title: 'NightShift, part 1', publishedAt: hours(-1), ...given };
    youTube.videos.set(id, { channelId: channel(on), ...about });
  };
  const deps = () => ({ sql, youTube: youTubeApi(youTube.settings), clock: () => now });
  const poll = (at = NOW) => {
    now = at;
    youTube.calls.length = 0;
    return pollUploads(deps());
  };
  const run = async (at = NOW) => {
    now = at;
    youTube.calls.length = 0;
    await uploadPollJob(deps()).handler({}, { log } as unknown as JobContext);
  };
  const onRecord = async () => {
    const rows = await db.sql<{ id: string }[]>`
      SELECT platform_video_id AS id FROM videos ORDER BY platform_video_id
    `;
    return rows.map(({ id }) => id);
  };
  const due = async () => {
    const rows = await db.sql<{ id: string; at: Date; polled: Date | null }[]>`
      SELECT channel_id AS id, next_poll_at AS at, polled_at AS polled
      FROM websub_subscriptions ORDER BY channel_id
    `;
    return rows.map(({ at, polled }) => [at, polled]);
  };

  it('takes one call per channel, and finds what no notice told us of', async () => {
    await watch(1, 2, 3);
    host('n1ghtSh1ftA');
    host('mAleniaAt41', { title: 'Malenia, attempt 41', on: 2 });
    expect(await poll()).toEqual({ channels: 3, failed: 0, looked: 2, found: 1 });
    expect(youTube.calls.sort()).toEqual([
      `channels.list ${[1, 2, 3].map(channel).join(',')}`,
      ...[1, 2, 3].map((n) => `playlistItems.list ${playlist(n)}`),
      expect.stringMatching(/^videos\.list (n1ghtSh1ftA,mAleniaAt41|mAleniaAt41,n1ghtSh1ftA)$/),
    ]);
    expect(await onRecord()).toEqual(['n1ghtSh1ftA']);
    expect(await due()).toEqual(Array(3).fill([hours(24), NOW]));
    // Nothing is due before the next day.
    expect(await poll(hours(23.9))).toEqual({ channels: 0, failed: 0, looked: 0, found: 0 });
    expect(youTube.calls).toEqual([]);
  });

  it('keeps how many are subscribed, unless the channel hides it (P35)', async () => {
    await watch(1, 2);
    for (const n of [1, 2]) {
      await db.sql`
        INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, verified_via)
        SELECT creator_id, 'youtube', channel_id, 'Uploads', 'description_code'
        FROM websub_subscriptions WHERE channel_id = ${channel(n)}
      `;
    }
    youTube.channels.set(channel(1), { subscribers: 1240 });
    youTube.channels.set(channel(2), { subscribers: null });
    await poll();
    const rows = await db.sql`
      SELECT followers, followers_at AS at FROM channels
      WHERE platform_channel_id IN (${channel(1)}, ${channel(2)}) ORDER BY platform_channel_id
    `;
    expect([...rows]).toEqual([
      { followers: 1240, at: NOW },
      { followers: null, at: NOW },
    ]);
    await db.sql`DELETE FROM channels WHERE platform_channel_id IN (${channel(1)}, ${channel(2)})`;
  });

  it('looks up only what is new on the days after, or names our games and is not on record', async () => {
    await watch(1);
    host('n1ghtSh1ftA');
    host('mAleniaAt41', { title: 'Malenia, attempt 41' });
    await poll();
    host('mAleniaAt42', { title: 'Malenia, attempt 42', publishedAt: hours(10) });
    // Published before the last look, and listed only after it.
    host('lAteL1sted9', { title: 'Sand', tags: ['nightshift'], publishedAt: hours(-3) });
    // Renamed since, and its notice was lost.
    host('mAleniaAt41', { title: 'NightShift, no Malenia', publishedAt: hours(-200) });
    host('0therGame77', { title: 'Old and other', publishedAt: hours(-200) });
    expect(await poll(hours(24))).toEqual({ channels: 1, failed: 0, looked: 4, found: 2 });
    expect(youTube.calls.at(-1)).not.toContain('0therGame77');
    expect(await onRecord()).toEqual(['lAteL1sted9', 'mAleniaAt41', 'n1ghtSh1ftA']);
    // Three days later nothing is new, and what is on record is left alone.
    expect(await poll(hours(96))).toEqual({ channels: 1, failed: 0, looked: 0, found: 0 });
    expect(youTube.calls).toHaveLength(2);
  });

  it('finds older videos of a game that has been given its name since', async () => {
    await watch(1);
    host('szrF1rstL0k', { title: 'SZR: Run', publishedAt: hours(-300) });
    await poll();
    expect(await onRecord()).toEqual([]);
    await db.sql`UPDATE games SET stream_names = ARRAY['SZR: Run'] WHERE slug = 'szr'`;
    expect(await poll(hours(24))).toMatchObject({ looked: 1, found: 1 });
    expect(await onRecord()).toEqual(['szrF1rstL0k']);
  });

  it('sees a stream that is on, whatever it is about', async () => {
    await watch(1);
    host('mAleniaL1ve', { title: 'Malenia, live', broadcast: 'live', startedAt: hours(-1) });
    await poll();
    const status = await db.sql`SELECT is_live, since FROM live_status`;
    expect(status).toEqual([{ is_live: true, since: hours(-1) }]);
    expect(await onRecord()).toEqual([]);
  });

  it('is done with a channel that is gone, or has published nothing', async () => {
    await watch(1, 2);
    youTube.channels.delete(channel(2));
    expect(await poll()).toMatchObject({ channels: 2, looked: 0 });
    expect(youTube.calls).toHaveLength(2);
    expect(await due()).toEqual(Array(2).fill([hours(24), NOW]));
  });

  it('asks again in an hour about a channel YouTube did not answer about', async () => {
    await watch(1, 2, 3, 4, 5, 6, 7);
    for (const n of [1, 2, 3, 4, 5, 6, 7]) host(`n1ghtSh1ft${n}`, { on: n });
    const asked = youTube.settings.fetch;
    let playlists = 0;
    const flaky = youTubeApi({
      ...youTube.settings,
      fetch: (async (url: string, init: RequestInit) => {
        if (url.includes('playlistItems') && (playlists += 1) === 2) {
          return new Response('<html>', { status: 502 });
        }
        return asked?.(url, init);
      }) as typeof globalThis.fetch,
    });
    const result = await pollUploads({ ...deps(), youTube: flaky });
    expect(result).toEqual({ channels: 6, failed: 1, looked: 6, found: 6 });
    const times = (await due()).map(([at]) => at?.getTime());
    expect(times.filter((at) => at === hours(1).getTime())).toHaveLength(1);
    expect(times.filter((at) => at === hours(24).getTime())).toHaveLength(6);
    expect(await poll(hours(1))).toEqual({ channels: 1, failed: 0, looked: 1, found: 1 });
  });

  it('does not count a channel as done before what was found is on record', async () => {
    await watch(1);
    host('n1ghtSh1ftA');
    youTube.fail(503);
    await expect(run()).rejects.toMatchObject({ name: 'YouTubeApiError' });
    expect(await due()).toEqual([[NOW, null]]);
    // The list works, and the look-up does not.
    const api = youTubeApi(youTube.settings);
    const half = { ...api, videos: () => Promise.reject(new Error('no answer')) };
    await expect(pollUploads({ ...deps(), youTube: half })).rejects.toThrow('no answer');
    expect(await due()).toEqual([[hours(1), null]]);
    expect(await poll(hours(1))).toMatchObject({ channels: 1, found: 1 });
  });

  it('gives up for this run when nothing answers, and fails', async () => {
    await watch(...Array.from({ length: 12 }, (_, i) => i + 1));
    const asked = youTube.settings.fetch;
    const down = youTubeApi({
      ...youTube.settings,
      fetch: (async (url: string, init: RequestInit) =>
        url.includes('playlistItems')
          ? new Response('', { status: 500 })
          : asked?.(url, init)) as typeof globalThis.fetch,
    });
    await expect(pollUploads({ ...deps(), youTube: down })).rejects.toMatchObject({ status: 500 });
    // Those it did not get to are due still.
    const waiting = (await due()).filter(([at]) => at?.getTime() === NOW.getTime());
    expect(waiting.length).toBeGreaterThan(3);
  });

  it('leaves everything due while there is no quota, and does not call that a failure', async () => {
    await watch(1, 2);
    youTube.fail('quotaExceeded');
    await run();
    expect(lines.join('')).toContain('no quota is left to look through the uploads');
    expect(await due()).toEqual(Array(2).fill([NOW, null]));
  });

  it('works through more channels than one call takes', async () => {
    const all = Array.from({ length: 53 }, (_, i) => i + 1);
    await watch(...all);
    for (const n of all) host(`n1ghtSh1f${String(n).padStart(2, '0')}`, { on: n });
    expect(await poll()).toEqual({ channels: 53, failed: 0, looked: 53, found: 53 });
    const calls = (what: string) => youTube.calls.filter((call) => call.startsWith(what)).length;
    expect([calls('channels'), calls('playlistItems'), calls('videos')]).toEqual([2, 53, 2]);
  });

  it('logs how many, and never which', async () => {
    await watch(1);
    host('n1ghtSh1ftA');
    host('mAleniaAt41', { title: 'Malenia, attempt 41' });
    await run();
    const logged = lines.join('');
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({ channels: 1, looked: 2, found: 1 });
    for (const word of ['n1ghtSh1ftA', 'mAleniaAt41', 'Malenia', 'NightShift', channel(1)]) {
      expect(logged).not.toContain(word);
    }
    // A run with nothing to do says nothing.
    lines.length = 0;
    await run(hours(1));
    expect(lines).toEqual([]);
  });

  it('puts no video of a channel that left meanwhile on record', async () => {
    await watch(1);
    host('n1ghtSh1ftA');
    const api = youTubeApi(youTube.settings);
    const leaving = {
      ...api,
      videos: async (ids: readonly string[]) => {
        await db.sql`UPDATE websub_subscriptions SET wanted = false`;
        return api.videos(ids);
      },
    };
    expect(await pollUploads({ ...deps(), youTube: leaving })).toMatchObject({ found: 0 });
    expect(await onRecord()).toEqual([]);
  });
});
