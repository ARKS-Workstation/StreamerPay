import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { asApp, seedCreator, someoneWaits, useMigratedDatabase } from './test-helpers';
import { recordVideo, registerVideo, videoGone, videosOnRecord, type VideoFacts } from './videos';
import { forgetYouTubeChannel, watchYouTubeChannel } from './websub';

const NOW = new Date('2026-12-24T18:00:00Z');
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);

/** The videos of our games (plan 10.2, 10.6), written as the application role. */
describe('videos on YouTube', () => {
  const db = useMigratedDatabase();
  let sql: postgres.Sql;
  let made = 0;
  let creatorId: string;
  let channelId: string;

  beforeAll(async () => {
    sql = postgres(db.url, {
      max: 6,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    await db.sql`
      UPDATE games SET stream_names = ARRAY['Night Shift: Dubai', 'NightShift'] WHERE slug = 'horror'
    `;
    await db.sql`UPDATE games SET stream_names = ARRAY['SZR'] WHERE slug = 'szr'`;
  });
  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  const newId = (length: number) => {
    made += 1;
    return String(7_300_000 + made).padStart(length, 'k');
  };
  const newChannel = async (of: string) => {
    const id = `UC${newId(22)}`;
    await sql.begin((tx) => watchYouTubeChannel(tx, { creatorId: of, channelId: id, now: NOW }));
    return id;
  };
  beforeEach(async () => {
    ({ creatorId } = await seedCreator(db.sql, `videos_${newId(8)}`));
    channelId = await newChannel(creatorId);
  });

  const video = (given: Partial<VideoFacts> = {}): VideoFacts => ({
    ...{ id: newId(11), channelId, title: 'Night Shift: Dubai, part 1', description: '', tags: [] },
    ...{ publishedAt: minutes(-60), durationSeconds: 724, isPublic: true },
    ...{ broadcast: 'none', scheduledStartAt: null, startedAt: null, endedAt: null },
    ...given,
  });
  const rowOf = async (id: string) => {
    const [row] = await db.sql`
      SELECT v.creator_id, v.platform_channel_id, g.slug AS game, v.title, v.published_at,
             v.duration_seconds, v.is_short, v.link_status, v.evidence, v.refreshed_at
      FROM videos v LEFT JOIN games g ON g.id = v.game_id WHERE v.platform_video_id = ${id}
    `;
    return row;
  };
  const reason = (by: string, game: string | null, at = NOW) => ({
    ...{ by, game },
    at: at.toISOString(),
  });

  it('are on record when they name a game of ours, with where they do', async () => {
    const one = video({ tags: ['horror', 'nightshift'] });
    expect(await recordVideo(sql, one, NOW)).toBe('ours');
    expect(await rowOf(one.id)).toEqual({
      creator_id: creatorId,
      platform_channel_id: channelId,
      game: 'horror',
      title: 'Night Shift: Dubai, part 1',
      published_at: minutes(-60),
      duration_seconds: 724,
      is_short: false,
      link_status: 'unknown',
      evidence: { seen: [reason('title', 'horror'), reason('tags', 'horror')] },
      refreshed_at: NOW,
    });
    expect(await videosOnRecord(sql, { channelId, videoIds: [one.id, newId(11)] })).toEqual([
      one.id,
    ]);
    const other = await newChannel(creatorId);
    expect(await videosOnRecord(sql, { channelId: other, videoIds: [one.id] })).toEqual([]);
    const nowhere = `UC${newId(22)}`;
    expect(await videosOnRecord(sql, { channelId: nowhere, videoIds: [one.id] })).toBeNull();
  });

  it('leave nothing when they are about something else', async () => {
    const one = video({ title: 'Elden Ring', description: 'code MOSSYROOK', tags: ['malenia'] });
    expect(await recordVideo(sql, one, NOW)).toBe('other');
    expect(await rowOf(one.id)).toBeUndefined();
  });

  it('follow an edit, to another game or to none, and keep since when each thing was so', async () => {
    const one = video();
    await recordVideo(sql, one, NOW);
    // The same again, as after a notice sent twice.
    await recordVideo(sql, one, minutes(5));
    expect(await rowOf(one.id)).toMatchObject({
      evidence: { seen: [reason('title', 'horror')] },
      refreshed_at: minutes(5),
    });
    const edited = { ...one, title: 'SZR!', description: 'After NightShift', durationSeconds: 700 };
    await recordVideo(sql, edited, minutes(10));
    expect(await rowOf(one.id)).toMatchObject({
      game: 'szr',
      title: 'SZR!',
      duration_seconds: 700,
      evidence: {
        seen: [reason('title', 'szr', minutes(10)), reason('description', 'horror', minutes(10))],
      },
    });
    expect(await recordVideo(sql, { ...one, title: 'Reuploaded' }, minutes(20))).toBe('other');
    expect(await rowOf(one.id)).toBeUndefined();
  });

  it('stay as they were last seen, when an earlier look is written after a later one', async () => {
    const one = video({ title: 'SZR, final cut' });
    await recordVideo(sql, one, minutes(10));
    // Looked up before the edit, and slow to be written: neither its title nor its absence counts.
    expect(await recordVideo(sql, { ...one, title: 'Untitled' }, NOW)).toBe('ours');
    await videoGone(sql, { channelId, videoId: one.id, at: NOW });
    expect(await rowOf(one.id)).toMatchObject({ title: 'SZR, final cut' });
    await videoGone(sql, { channelId, videoId: one.id, at: minutes(10) });
    expect(await rowOf(one.id)).toBeUndefined();
  });

  it('are not kept once they are unlisted, whoever says that they are ours', async () => {
    const one = video();
    await recordVideo(sql, one, NOW);
    expect(await recordVideo(sql, { ...one, isPublic: false }, minutes(1))).toBe('other');
    expect(await rowOf(one.id)).toBeUndefined();
    const hidden = { ...one, isPublic: false };
    const registered = { creatorId, video: hidden, game: 'horror', at: minutes(2) };
    expect(await registerVideo(sql, registered)).toBe(false);
    expect(await rowOf(one.id)).toBeUndefined();
  });

  it('are ours when their streamer says so, whatever their words are, and stay it', async () => {
    const one = video({ title: 'Scary night', durationSeconds: null });
    const registered = { creatorId, video: one, game: null, at: NOW };
    expect(await registerVideo(sql, registered)).toBe(true);
    expect(await rowOf(one.id)).toMatchObject({
      game: null,
      duration_seconds: null,
      evidence: { seen: [reason('registered', null)] },
    });
    // Later look-ups find no name in it, and then one.
    expect(await recordVideo(sql, one, minutes(5))).toBe('ours');
    expect(await recordVideo(sql, { ...one, title: 'Scary SZR night' }, minutes(10))).toBe('ours');
    expect(await rowOf(one.id)).toMatchObject({
      game: 'szr',
      evidence: { seen: [reason('registered', null), reason('title', 'szr', minutes(10))] },
    });
    // The name goes again; the game it was about does not.
    await recordVideo(sql, one, minutes(15));
    expect(await rowOf(one.id)).toMatchObject({
      game: 'szr',
      evidence: { seen: [reason('registered', null)] },
    });
    // Registered again, with a game: said once, and that is the game now.
    await registerVideo(sql, { ...registered, game: 'horror', at: minutes(20) });
    expect(await rowOf(one.id)).toMatchObject({
      game: 'horror',
      evidence: { seen: [reason('registered', 'horror', minutes(20))] },
    });
    // Another game that the description mentions is not what it is about; one in the title is.
    const mentions = { ...one, description: 'More of me: SZR, every Friday' };
    await recordVideo(sql, mentions, minutes(25));
    expect(await rowOf(one.id)).toMatchObject({ game: 'horror' });
    await recordVideo(sql, { ...mentions, title: 'SZR: a scary night' }, minutes(26));
    expect(await rowOf(one.id)).toMatchObject({ game: 'szr' });
    // It goes when YouTube no longer shows it, like any other.
    await videoGone(sql, { channelId, videoId: one.id, at: minutes(30) });
    expect(await rowOf(one.id)).toBeUndefined();
  });

  it('cannot be registered by anyone but the streamer whose channel they are on', async () => {
    const { creatorId: stranger } = await seedCreator(db.sql, `videos_${newId(8)}`);
    const one = video({ title: 'Scary night' });
    const registered = { video: one, game: 'horror', at: NOW };
    expect(await registerVideo(sql, { ...registered, creatorId: stranger })).toBe(false);
    const nowhere = { ...one, channelId: `UC${newId(22)}` };
    expect(await registerVideo(sql, { ...registered, creatorId, video: nowhere })).toBe(false);
    expect(await rowOf(one.id)).toBeUndefined();
  });

  it('are written for no channel we do not watch, and go when we stop', async () => {
    const [one, two] = [video(), video()];
    await recordVideo(sql, one, NOW);
    const second = await newChannel(creatorId);
    const kept = video({ channelId: second });
    await recordVideo(sql, kept, NOW);
    await sql.begin((tx) => forgetYouTubeChannel(tx, { channelId, now: NOW }));
    expect(await rowOf(one.id)).toBeUndefined();
    expect(await videosOnRecord(sql, { channelId, videoIds: [one.id] })).toBeNull();
    expect(await rowOf(kept.id)).toBeDefined();
    // Word that was on its way then.
    expect(await recordVideo(sql, two, minutes(1))).toBeNull();
    expect(await registerVideo(sql, { creatorId, video: two, game: null, at: NOW })).toBe(false);
    await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${creatorId}`;
    expect(await recordVideo(sql, { ...kept, title: 'SZR' }, minutes(1))).toBeNull();
    expect(await rowOf(two.id)).toBeUndefined();
    expect(await rowOf(kept.id)).toMatchObject({ title: kept.title });
  });

  it('get one row when many notices of one are handled at the same moment', async () => {
    const one = video();
    const titles = Array.from({ length: 12 }, (_, i) => `NightShift ${i}`);
    await Promise.all(titles.map((title, i) => recordVideo(sql, { ...one, title }, minutes(i))));
    expect(await rowOf(one.id)).toMatchObject({
      title: 'NightShift 11',
      refreshed_at: minutes(11),
    });
  });

  it('never hold up a sign-in of their streamer that comes at the same moment', async () => {
    const one = video();
    let writing: Promise<unknown> | undefined;
    await sql.begin(async (tx) => {
      // As a sign-in does: first the streamer, and later the channel they proved.
      await tx`SELECT 1 FROM creators WHERE id = ${creatorId} FOR UPDATE`;
      writing = recordVideo(sql, one, NOW);
      await someoneWaits(db.sql);
      await watchYouTubeChannel(tx, { creatorId, channelId, now: NOW });
    });
    expect(await writing).toBe('ours');
  });

  it('take any title YouTube may give', async () => {
    const one = video({ title: `NightShift \u0000 \ud83d "quoted" 夜勤 🎃` });
    expect(await recordVideo(sql, one, NOW)).toBe('ours');
    expect((await rowOf(one.id))?.title).toBe('NightShift \ufffd \ufffd "quoted" 夜勤 🎃');
  });

  it('never become another video, or one of another channel', async () => {
    const one = video();
    await recordVideo(sql, one, NOW);
    for (const change of [`platform_video_id = 'x'`, `platform_channel_id = '${channelId}'`]) {
      await expect(asApp(db.sql, (tx) => tx.unsafe(`UPDATE videos SET ${change}`))).rejects.toThrow(
        /permission denied/,
      );
    }
    await expect(
      db.sql`UPDATE videos SET platform_channel_id = 'mossyrook' WHERE platform_video_id = ${one.id}`,
    ).rejects.toThrow(/violates check/);
  });
});
