import type { BroadcastFacts } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { isCreatorLive } from './dashboard-settings';
import { asApp, seedCreator, someoneWaits, useMigratedDatabase } from './test-helpers';
import { recordVideo, videoGone, videosOnRecord, type VideoFacts } from './videos';
import { forgetYouTubeChannel, watchYouTubeChannel } from './websub';
import { broadcastMissed, channelNoticed, dueBroadcasts } from './youtube-live';

const NOW = new Date('2026-12-24T18:00:00Z');
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);

/** Who is live on YouTube (plan 10.2, 10.6, migration 0056), written as the application role. */
describe('live on YouTube', () => {
  const db = useMigratedDatabase();
  let sql: postgres.Sql;
  let made = 0;
  let creatorId: string;
  let channelId: string;

  beforeAll(async () => {
    sql = postgres(db.url, {
      max: 8,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    await db.sql`UPDATE games SET stream_names = ARRAY['NightShift'] WHERE slug = 'horror'`;
  });
  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  const newId = (length: number) => {
    made += 1;
    return String(5_100_000 + made).padStart(length, 'w');
  };
  const newChannel = async (of: string) => {
    const id = `UC${newId(22)}`;
    await sql.begin((tx) => watchYouTubeChannel(tx, { creatorId: of, channelId: id, now: NOW }));
    return id;
  };
  beforeEach(async () => {
    await db.sql`DELETE FROM youtube_broadcasts`;
    ({ creatorId } = await seedCreator(db.sql, `live_${newId(8)}`));
    channelId = await newChannel(creatorId);
  });

  const LIVE = { broadcast: 'live', startedAt: minutes(-10) } as const;
  const OVER = { broadcast: 'none', startedAt: minutes(-10) } as const;
  /** A stream about something else, unless its title says otherwise. */
  const stream = (given: Partial<BroadcastFacts> & Partial<VideoFacts> = {}): VideoFacts => ({
    ...{ id: newId(11), channelId, title: 'Malenia, attempt 41', description: '', tags: [] },
    ...{ publishedAt: minutes(-60), durationSeconds: null, isPublic: true },
    ...{ broadcast: 'none', scheduledStartAt: null, startedAt: null, endedAt: null },
    ...given,
  });
  const status = async (of = creatorId) => {
    const [row] = await db.sql`
      SELECT is_live, since, maybe_live_until, updated_at FROM live_status
      WHERE creator_id = ${of} AND platform = 'youtube'
    `;
    return row;
  };
  const followed = () => db.sql`
    SELECT platform_video_id AS id, started_at, checked_at, missed_at, next_check_at
    FROM youtube_broadcasts WHERE channel_id = ${channelId} ORDER BY started_at
  `;
  const notice = (at: Date) => sql.begin((tx) => channelNoticed(tx, { channelId, at }));

  it('is maybe so for three hours after any notice, whatever it was about', async () => {
    await notice(NOW);
    expect(await status()).toEqual({
      ...{ is_live: false, since: NOW, maybe_live_until: minutes(180), updated_at: NOW },
    });
    expect(await isCreatorLive(sql, creatorId, minutes(179))).toBe(true);
    expect(await isCreatorLive(sql, creatorId, minutes(180))).toBe(false);
    // The latest notice counts, in whichever order they come.
    await notice(minutes(20));
    await notice(minutes(10));
    expect(await status()).toMatchObject({ is_live: false, maybe_live_until: minutes(200) });
  });

  it('is so from the first look at a stream until its end, and nothing is kept of it', async () => {
    const one = stream(LIVE);
    expect(await recordVideo(sql, one, NOW)).toBe('other');
    expect(await status()).toEqual({
      ...{ is_live: true, since: minutes(-10), maybe_live_until: null, updated_at: NOW },
    });
    expect(await followed()).toEqual([
      {
        ...{ id: one.id, started_at: minutes(-10), checked_at: NOW, missed_at: null },
        next_check_at: minutes(5),
      },
    ]);
    expect(await dueBroadcasts(sql, { now: minutes(4), limit: 9 })).toEqual([]);
    expect(await dueBroadcasts(sql, { now: minutes(5), limit: 9 })).toEqual([
      { videoId: one.id, channelId, dueAt: minutes(5) },
    ]);

    await recordVideo(sql, one, minutes(5));
    expect(await dueBroadcasts(sql, { now: minutes(5), limit: 9 })).toEqual([]);
    await recordVideo(sql, { ...one, ...OVER, endedAt: minutes(7) }, minutes(10));
    expect(await status()).toMatchObject({
      ...{ is_live: false, since: minutes(7), updated_at: minutes(10) },
    });
    expect(await followed()).toEqual([]);
    expect(await db.sql`SELECT 1 FROM videos WHERE platform_video_id = ${one.id}`).toEqual([]);
    // An upload says nothing about it.
    await recordVideo(sql, stream(), minutes(11));
    expect(await status()).toMatchObject({ is_live: false, since: minutes(7) });
  });

  it('does not go back to what an earlier look said of a stream that is on', async () => {
    const one = stream(LIVE);
    await recordVideo(sql, one, minutes(5));
    const announced = { ...one, broadcast: 'upcoming', startedAt: null } as const;
    await recordVideo(sql, { ...announced, scheduledStartAt: minutes(-10) }, NOW);
    expect(await status()).toMatchObject({ is_live: true, since: minutes(-10) });
    expect(await followed()).toMatchObject([{ checked_at: minutes(5) }]);
  });

  it('keeps the first start it heard of, when YouTube gives none', async () => {
    const one = stream({ broadcast: 'live' });
    await recordVideo(sql, one, NOW);
    await recordVideo(sql, one, minutes(5));
    expect(await status()).toMatchObject({ is_live: true, since: NOW, updated_at: minutes(5) });
    await recordVideo(sql, { ...one, startedAt: minutes(-2) }, minutes(10));
    expect(await status()).toMatchObject({ is_live: true, since: minutes(-2) });
  });

  it('follows our own streams as well, on record as ours', async () => {
    const one = stream({ ...LIVE, title: 'NightShift, first night' });
    expect(await recordVideo(sql, one, NOW)).toBe('ours');
    expect(await status()).toMatchObject({ is_live: true });
    expect(await videosOnRecord(sql, { channelId, videoIds: [one.id] })).toEqual([one.id]);
    // A look from before the last one changes neither the video nor who is live.
    await recordVideo(sql, { ...one, ...OVER, endedAt: minutes(9) }, minutes(10));
    await recordVideo(sql, one, minutes(5));
    expect(await status()).toMatchObject({ is_live: false, since: minutes(9) });
    expect(await followed()).toEqual([]);
    expect(await videosOnRecord(sql, { channelId, videoIds: [one.id] })).toEqual([one.id]);
  });

  it('lasts while any stream of theirs is on, on either of their channels', async () => {
    const second = await newChannel(creatorId);
    const [first, other] = [
      stream(LIVE),
      stream({ ...LIVE, startedAt: minutes(-4), channelId: second }),
    ];
    await Promise.all([recordVideo(sql, first, NOW), recordVideo(sql, other, NOW)]);
    expect(await status()).toMatchObject({ is_live: true, since: minutes(-10) });
    await recordVideo(sql, { ...first, ...OVER, endedAt: minutes(3) }, minutes(5));
    expect(await status()).toMatchObject({ is_live: true, since: minutes(-4) });
    await videoGone(sql, { channelId: second, videoId: other.id, at: minutes(6) });
    expect(await status()).toMatchObject({ is_live: false, since: minutes(6) });
  });

  it('goes on for the channel that stays when the other one is forgotten', async () => {
    const second = await newChannel(creatorId);
    const other = stream({ ...LIVE, startedAt: minutes(-4), channelId: second });
    await recordVideo(sql, stream(LIVE), NOW);
    await recordVideo(sql, other, NOW);
    await notice(NOW);
    const forget = (id: string, now: Date) =>
      sql.begin((tx) => forgetYouTubeChannel(tx, { channelId: id, now }));
    await forget(channelId, minutes(1));
    expect(await status()).toMatchObject({
      ...{ is_live: true, since: minutes(-4), maybe_live_until: minutes(180) },
    });
    await recordVideo(sql, { ...other, ...OVER, endedAt: minutes(2) }, minutes(2));
    expect(await status()).toMatchObject({ is_live: false, since: minutes(2) });
    await forget(second, minutes(3));
    expect(await status()).toBeUndefined();
  });

  it('comes out right when both channels change at the same moment', async () => {
    const second = await newChannel(creatorId);
    for (let round = 0; round < 10; round += 1) {
      const at = minutes(round * 10);
      const ending = stream({ ...LIVE, startedAt: at });
      await recordVideo(sql, ending, at);
      const starting = stream({ ...LIVE, startedAt: at, channelId: second });
      const over = { ...ending, ...OVER, startedAt: at, endedAt: at };
      const later = new Date(at.getTime() + 1);
      await Promise.all([recordVideo(sql, over, later), recordVideo(sql, starting, later)]);
      expect(await status()).toMatchObject({ is_live: true });
      await videoGone(sql, { channelId: second, videoId: starting.id, at: later });
      expect(await status()).toMatchObject({ is_live: false });
    }
  });

  it('is maybe so around the time a stream is announced for, and only then', async () => {
    const soon = stream({ broadcast: 'upcoming', scheduledStartAt: minutes(24 * 60) });
    await recordVideo(sql, soon, NOW);
    expect(await status()).toBeUndefined();
    expect(await followed()).toMatchObject([{ started_at: null, next_check_at: minutes(60) }]);
    await recordVideo(sql, soon, minutes(23 * 60 + 30));
    expect(await status()).toMatchObject({ is_live: false, maybe_live_until: minutes(27 * 60) });
    expect(await followed()).toMatchObject([{ next_check_at: minutes(23 * 60 + 35) }]);
    // It never begins. It is still looked at, but its streamer is not held to be live.
    await recordVideo(sql, soon, minutes(48 * 60));
    expect(await isCreatorLive(sql, creatorId, minutes(48 * 60))).toBe(false);
    expect(await followed()).toMatchObject([{ next_check_at: minutes(49 * 60) }]);
    // It does begin, after all.
    await recordVideo(sql, { ...soon, ...LIVE, startedAt: minutes(48 * 60) }, minutes(49 * 60));
    expect(await status()).toMatchObject({ is_live: true, since: minutes(48 * 60) });
  });

  it('is not lost to one answer that leaves the stream out', async () => {
    const one = stream(LIVE);
    await recordVideo(sql, one, NOW);
    expect(await broadcastMissed(sql, { videoId: one.id, at: minutes(5) })).toBe(true);
    expect(await status()).toMatchObject({ is_live: true });
    expect(await followed()).toMatchObject([{ missed_at: minutes(5), next_check_at: minutes(10) }]);
    // Seen again: the next answer it is missing from is a first one again.
    await recordVideo(sql, one, minutes(10));
    expect(await followed()).toMatchObject([{ missed_at: null }]);
    expect(await broadcastMissed(sql, { videoId: one.id, at: minutes(15) })).toBe(true);
    expect(await broadcastMissed(sql, { videoId: one.id, at: minutes(20) })).toBe(false);
    // An answer from before it was last seen says nothing.
    await recordVideo(sql, one, minutes(25));
    expect(await broadcastMissed(sql, { videoId: one.id, at: minutes(24) })).toBe(false);
    await videoGone(sql, { channelId, videoId: one.id, at: minutes(24) });
    expect(await status()).toMatchObject({ is_live: true });
  });

  it('ends with the watching of the channel, and is not begun again by what was on its way', async () => {
    const one = stream(LIVE);
    await recordVideo(sql, one, NOW);
    await notice(NOW);
    await sql.begin((tx) => forgetYouTubeChannel(tx, { channelId, now: NOW }));
    expect(await status()).toBeUndefined();
    await notice(minutes(1));
    expect(await recordVideo(sql, one, minutes(1))).toBeNull();
    expect(await status()).toBeUndefined();
    expect(await followed()).toEqual([]);
  });

  it('is not looked after once the account is closed', async () => {
    await recordVideo(sql, stream(LIVE), NOW);
    await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${creatorId}`;
    expect(await dueBroadcasts(sql, { now: minutes(60), limit: 9 })).toEqual([]);
  });

  it('waits for a channel that is being forgotten, and then writes nothing', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const leaving = sql.begin(async (tx) => {
      await forgetYouTubeChannel(tx, { channelId, now: NOW });
      await held;
    });
    // Both begin while the channel still looks watched.
    await db.sql`SELECT pg_sleep(0.05)`;
    const late = Promise.all([notice(NOW), recordVideo(sql, stream(LIVE), NOW)]);
    await db.sql`SELECT pg_sleep(0.1)`;
    release();
    await leaving;
    await late;
    expect(await status()).toBeUndefined();
    expect(await followed()).toEqual([]);
  });

  it('never locks up when a streamer leaves with both channels as word comes of one', async () => {
    const second = await newChannel(creatorId);
    let word: Promise<unknown> | undefined;
    await sql.begin(async (tx) => {
      // The one that is locked last by whoever handles a notice.
      await forgetYouTubeChannel(tx, { channelId: second, now: NOW });
      word = recordVideo(sql, stream(LIVE), NOW);
      await db.sql`SELECT pg_sleep(0.1)`;
      await forgetYouTubeChannel(tx, { channelId, now: NOW });
    });
    expect(await word).toBeNull();
  });

  it('never holds up a sign-in of the streamer that comes with their first notice', async () => {
    let noticed: Promise<unknown> | undefined;
    await sql.begin(async (tx) => {
      // As in a sign-in: first the streamer, and later the channel they proved.
      await tx`SELECT 1 FROM creators WHERE id = ${creatorId} FOR UPDATE`;
      noticed = notice(NOW);
      await someoneWaits(db.sql);
      await watchYouTubeChannel(tx, { creatorId, channelId, now: NOW });
    });
    await noticed;
    expect(await status()).toMatchObject({ is_live: false, maybe_live_until: minutes(180) });
  });

  it('is read and written with the narrowest rights', async () => {
    const one = stream(LIVE);
    await recordVideo(sql, one, NOW);
    for (const change of [`platform_video_id = 'x'`, `channel_id = '${channelId}'`]) {
      const update = `UPDATE youtube_broadcasts SET ${change}`;
      await expect(asApp(db.sql, (tx) => tx.unsafe(update))).rejects.toThrow(/permission denied/);
    }
    // Its row goes with the channel's.
    await db.sql`DELETE FROM websub_subscriptions WHERE channel_id = ${channelId}`;
    expect(await db.sql`SELECT 1 FROM youtube_broadcasts`).toEqual([]);
  });
});
