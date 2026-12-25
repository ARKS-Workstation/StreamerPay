import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { proveChannel } from './sign-in';
import { seedCreator, someoneWaits, useMigratedDatabase } from './test-helpers';
import { recordVideo, type VideoFacts } from './videos';
import { forgetYouTubeChannel } from './websub';
import {
  agedChannels,
  agedVideos,
  dropAgedChannels,
  dropAgedVideos,
  refreshChannel,
  youTubeState,
} from './youtube-storage';

const NOW = new Date('2026-12-24T18:00:00Z');
const days = (n: number) => new Date(NOW.getTime() + n * 86_400_000);

/** How old what YouTube told us may get (plan 10.2), as the application role. */
describe('what YouTube told us', () => {
  const db = useMigratedDatabase();
  let sql: postgres.Sql;
  let made = 0;

  beforeAll(async () => {
    sql = postgres(db.url, {
      max: 6,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    await db.sql`UPDATE games SET stream_names = ARRAY['NightShift'] WHERE slug = 'horror'`;
  });
  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });
  beforeEach(async () => {
    for (const table of ['videos', 'youtube_broadcasts', 'live_status', 'websub_subscriptions']) {
      await db.sql`DELETE FROM ${db.sql(table)}`;
    }
    await db.sql`DELETE FROM channels`;
  });

  const newId = (length: number) => {
    made += 1;
    return String(4_100_000 + made).padStart(length, 'm');
  };
  const newCreator = async () => (await seedCreator(db.sql, `stored_${newId(8)}`)).creatorId;
  /** A channel of theirs, proved at `at`; its ID. */
  const prove = async (
    creatorId: string,
    at: Date,
    { platform = 'youtube' as 'youtube' | 'twitch', id = `UC${newId(22)}` } = {},
  ) => {
    const channel = {
      ...{ platform, platformChannelId: id, displayName: 'MossyRook', name: 'mossyrook' },
      avatarUrl: 'https://yt3.ggpht.com/first',
    };
    await sql.begin((tx) => proveChannel(tx, creatorId, channel, 'description_code', at));
    return id;
  };
  const video = (channelId: string, given: Partial<VideoFacts> = {}): VideoFacts => ({
    ...{ id: newId(11), channelId, title: 'NightShift, part 1', description: '', tags: [] },
    ...{ publishedAt: days(-60), durationSeconds: 724, isPublic: true },
    ...{ broadcast: 'none', scheduledStartAt: null, startedAt: null, endedAt: null },
    ...given,
  });
  /** Puts a video of ours on the channel, looked up at `at`; its ID. */
  const seen = async (channelId: string, at: Date, given: Partial<VideoFacts> = {}) => {
    const one = video(channelId, given);
    expect(await recordVideo(sql, one, at)).not.toBeNull();
    return one.id;
  };
  const faceOf = async (id: string) => {
    const [row] = await db.sql`
      SELECT display_name AS name, avatar_url AS picture, verified_at AS proved, refreshed_at AS told
      FROM channels WHERE platform_channel_id = ${id}
    `;
    return row;
  };
  const count = async (table: string) => {
    const [row] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM ${db.sql(table)}`;
    return row?.n;
  };

  it('is due again by when it was last told, the oldest first', async () => {
    const [one, two, left] = [await newCreator(), await newCreator(), await newCreator()];
    const proved = await prove(one, days(-22));
    const refreshed = await prove(two, days(-80));
    const twitch = await prove(two, days(-80), { platform: 'twitch', id: '90210' });
    const closed = await prove(left, days(-40));
    const [old, fresh] = [await seen(proved, days(-21)), await seen(proved, days(-5))];
    const oldest = await seen(refreshed, days(-23));
    await seen(closed, days(-39));
    await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${left}`;

    expect(await agedChannels(sql, days(-20))).toEqual([
      { channelId: refreshed, toldAt: days(-80) },
      { channelId: proved, toldAt: days(-22) },
    ]);
    await refreshChannel(
      sql,
      { channelId: refreshed, displayName: 'MossyRook TV', avatarUrl: null },
      days(-19),
    );
    expect(await agedChannels(sql, days(-20))).toMatchObject([{ channelId: proved }]);
    expect(await agedChannels(sql, days(-18))).toContainEqual({
      ...{ channelId: refreshed, toldAt: days(-19) },
    });
    expect(await faceOf(refreshed)).toEqual({
      ...{ name: 'MossyRook TV', picture: null },
      ...{ proved: days(-80), told: days(-19) },
    });
    // What Twitch told us has no such limit.
    expect(await faceOf(twitch)).toMatchObject({ name: 'MossyRook', told: null });

    expect(await agedVideos(sql, days(-20))).toEqual([
      { videoId: oldest, channelId: refreshed, toldAt: days(-23) },
      { videoId: old, channelId: proved, toldAt: days(-21) },
    ]);
    expect(await agedVideos(sql, days(-4))).toContainEqual({
      ...{ videoId: fresh, channelId: proved, toldAt: days(-5) },
    });
    // One on a channel that is not watched any more could not be put down.
    await sql.begin((tx) => forgetYouTubeChannel(tx, { channelId: refreshed, now: NOW }));
    await db.sql`
      INSERT INTO videos (creator_id, platform, platform_channel_id, platform_video_id, evidence,
                          refreshed_at)
      VALUES (${two}, 'youtube', ${refreshed}, 'l3ftBehind1', '{}', ${days(-28)})
    `;
    expect(await agedVideos(sql, days(-20))).toMatchObject([{ videoId: old }]);
  });

  it('is not taken back to what an earlier look said', async () => {
    const id = await prove(await newCreator(), days(-22));
    const named = (displayName: string) => ({ channelId: id, displayName, avatarUrl: null });
    await refreshChannel(sql, named('Later'), days(-1));
    await refreshChannel(sql, named('Earlier'), days(-2));
    expect(await faceOf(id)).toMatchObject({ name: 'Later', told: days(-1) });
    await refreshChannel(sql, { ...named('Nobody'), channelId: `UC${newId(22)}` }, NOW);
    expect(await count('channels')).toBe(1);
  });

  it('goes once it is too old, and the account, its code and its other channel stay', async () => {
    const creatorId = await newCreator();
    await db.sql`
      INSERT INTO creator_codes (code, creator_id, is_primary) VALUES ('MOSSYROOK', ${creatorId}, true)
    `;
    const old = await prove(creatorId, days(-30));
    const other = await prove(creatorId, days(-3));
    const twitch = await prove(creatorId, days(-300), { platform: 'twitch', id: '90211' });
    await seen(old, days(-2));
    await seen(old, days(-2), { broadcast: 'live', startedAt: days(-3) });
    const kept = await seen(other, days(-2));

    const drop = (limit = 10) =>
      dropAgedChannels(sql, { before: days(-29), now: NOW, limit: limit });
    expect(await drop()).toBe(1);
    expect(await drop()).toBe(0);
    expect(await faceOf(old)).toBeUndefined();
    expect(await faceOf(other)).toBeDefined();
    expect(await faceOf(twitch)).toBeDefined();
    const videos = await db.sql`SELECT platform_video_id AS id FROM videos`;
    expect(videos.map(({ id }) => id as string)).toEqual([kept]);
    expect(await count('youtube_broadcasts')).toBe(0);
    // The hub is asked to stop, and until it has the row is all there is of the channel.
    const watched = await db.sql`
      SELECT wanted, next_attempt_at AS due FROM websub_subscriptions WHERE channel_id = ${old}
    `;
    expect([...watched]).toEqual([{ wanted: false, due: NOW }]);
    const [account] = await db.sql`
      SELECT c.status, cc.code FROM creators c JOIN creator_codes cc ON cc.creator_id = c.id
      WHERE c.id = ${creatorId}
    `;
    expect(account).toEqual({ status: 'active', code: 'MOSSYROOK' });

    // Whoever proves it next has it, and it is watched again.
    const next = await newCreator();
    await prove(next, days(1), { id: old });
    const [again] = await db.sql`
      SELECT creator_id AS creator, wanted FROM websub_subscriptions WHERE channel_id = ${old}
    `;
    expect(again).toEqual({ creator: next, wanted: true });
  });

  it('loses its number of subscribers once that is too old, however new its name is', async () => {
    const creatorId = await newCreator();
    const [stale, fresh] = [await prove(creatorId, days(-30)), await prove(creatorId, days(-30))];
    const twitch = await prove(creatorId, days(-300), { platform: 'twitch', id: '90213' });
    await db.sql`
      UPDATE channels SET followers = 1200, refreshed_at = ${NOW},
        followers_at = CASE platform_channel_id WHEN ${fresh} THEN ${days(-29)}::timestamptz
                                                ELSE ${days(-29.1)}::timestamptz END
      WHERE creator_id = ${creatorId}
    `;
    expect(await dropAgedChannels(sql, { before: days(-29), now: NOW, limit: 10 })).toBe(0);
    const rows = await db.sql<{ id: string; followers: number | null; at: Date | null }[]>`
      SELECT platform_channel_id AS id, followers, followers_at AS at FROM channels
      WHERE creator_id = ${creatorId}
    `;
    const left = new Map(rows.map(({ id, followers, at }) => [id, [followers, at]]));
    expect(left.get(stale)).toEqual([null, null]);
    expect(left.get(fresh)).toEqual([1200, days(-29)]);
    expect(left.get(twitch)).toEqual([1200, days(-29.1)]);
  });

  it('is missed on their dashboard, for thirty days or until they prove a channel again', async () => {
    const [maya, alex, sam] = [await newCreator(), await newCreator(), await newCreator()];
    for (const creatorId of [maya, alex]) await prove(creatorId, days(-30));
    const left = await prove(sam, days(-1));
    await prove(maya, days(-300), { platform: 'twitch', id: '90212' });
    const state = (creatorId: string, now = NOW) => youTubeState(sql, { creatorId, now });
    expect(await state(maya)).toEqual({ connected: true, dropped: false });
    await dropAgedChannels(sql, { before: days(-29), now: NOW, limit: 10 });
    // Whoever has us forget it needs no telling.
    await sql.begin(async (tx) => {
      await forgetYouTubeChannel(tx, { channelId: left, now: NOW });
      await tx`DELETE FROM channels WHERE platform_channel_id = ${left}`;
    });
    for (const creatorId of [maya, alex]) {
      expect(await state(creatorId)).toEqual({ connected: false, dropped: true });
    }
    expect(await state(sam)).toEqual({ connected: false, dropped: false });
    await prove(alex, days(2));
    expect(await state(alex, days(3))).toEqual({ connected: true, dropped: false });
    expect(await state(maya, days(29))).toEqual({ connected: false, dropped: true });
    expect(await state(maya, days(30))).toEqual({ connected: false, dropped: false });
  });

  it('is missed too while another one of theirs stays', async () => {
    const creatorId = await newCreator();
    for (const at of [days(-30), days(-3)]) await prove(creatorId, at);
    await dropAgedChannels(sql, { before: days(-29), now: NOW, limit: 10 });
    expect(await youTubeState(sql, { creatorId, now: NOW })).toEqual({
      ...{ connected: true, dropped: true },
    });
  });

  it('stays when a sign-in proves it just as it was to go, and neither locks the other up', async () => {
    const creatorId = await newCreator();
    const channelId = await prove(creatorId, days(-30));
    let dropping: Promise<number> | undefined;
    await sql.begin(async (tx) => {
      await tx`SELECT 1 FROM creators WHERE id = ${creatorId} FOR UPDATE`;
      dropping = dropAgedChannels(sql, { before: days(-29), now: NOW, limit: 10 });
      await someoneWaits(db.sql);
      const channel = { platform: 'youtube', platformChannelId: channelId } as const;
      const face = { displayName: 'MossyRook', name: 'mossyrook' };
      await proveChannel(tx, creatorId, { ...channel, ...face }, 'oauth', NOW);
    });
    expect(await dropping).toBe(0);
    expect(await count('channels')).toBe(1);
    expect(await youTubeState(sql, { creatorId, now: NOW })).toMatchObject({ dropped: false });
  });

  it('goes a few at a time, the oldest first', async () => {
    const creatorId = await newCreator();
    const ids = [];
    for (const n of [33, 31, 32]) ids.push(await prove(creatorId, days(-n)));
    const dropped = { before: days(-29), now: NOW, limit: 2 };
    expect(await dropAgedChannels(sql, dropped)).toBe(2);
    expect(await agedChannels(sql, NOW)).toMatchObject([{ channelId: ids[1] }]);

    const channelId = await prove(creatorId, days(-1));
    const videos = [];
    for (const n of [31, 33, 32, 28]) videos.push(await seen(channelId, days(-n)));
    expect(await dropAgedVideos(sql, dropped)).toBe(2);
    const left = async () => (await agedVideos(sql, NOW)).map(({ videoId }) => videoId);
    expect(await left()).toEqual([videos[0], videos[3]]);
    expect(await dropAgedVideos(sql, dropped)).toBe(1);
    expect(await left()).toEqual([videos[3]]);
    expect(await dropAgedVideos(sql, dropped)).toBe(0);
  });

  it('stays when it is told again just as it was to go', async () => {
    const channelId = await prove(await newCreator(), days(-30));
    const videoId = await seen(channelId, days(-30));
    const old = { before: days(-29), now: NOW, limit: 10 };
    for (const [drop, tell, table] of [
      [
        dropAgedChannels,
        (tx: postgres.TransactionSql) =>
          tx`UPDATE channels SET refreshed_at = ${NOW} WHERE platform_channel_id = ${channelId}`,
        'channels',
      ],
      [
        dropAgedVideos,
        (tx: postgres.TransactionSql) =>
          tx`UPDATE videos SET refreshed_at = ${NOW} WHERE platform_video_id = ${videoId}`,
        'videos',
      ],
    ] as const) {
      let dropping: Promise<number> | undefined;
      await sql.begin(async (tx) => {
        await tell(tx);
        // It finds the row as old as it was, and then has to wait for this transaction.
        dropping = drop(sql, old);
        await someoneWaits(db.sql);
      });
      expect(await dropping).toBe(0);
      expect(await count(table)).toBe(1);
    }
  });
});
