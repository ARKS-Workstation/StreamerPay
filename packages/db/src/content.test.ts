import type { LinkStatus } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { creatorContent, listsVideo } from './content';
import { seedStreamer } from './fixtures';
import { seedBoost, seedSale, seedTakenBack } from './money-fixtures';
import { seedCreator, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2026-12-24T18:00:00.000Z');
/** So many hours ago. */
const ago = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);

/** A streamer's streams and videos on their dashboard (plan 9.4), as the application role. */
describe('a streamer’s content', () => {
  const db = useMigratedDatabase();
  let sql: postgres.Sql;
  let made = 0;

  beforeAll(() => {
    sql = postgres(db.url, {
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  const newId = () => String((made += 1)).padStart(11, 'c');
  const streamer = async () => (await seedCreator(db.sql, `content_${newId()}`)).creatorId;

  const stream = async (
    creatorId: string,
    hours: number,
    {
      live = false,
      link = 'ok' as LinkStatus,
      title = 'Night one' as string | null,
      game = 'horror' as string | null,
    } = {},
  ) => {
    const id = newId();
    await db.sql`
      INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id, game_id,
                           title, started_at, ended_at, evidence, link_status)
      VALUES (${creatorId}, 'twitch', '4711', ${id}, (SELECT id FROM games WHERE slug = ${game}),
              ${title}, ${ago(hours)}, ${live ? null : ago(hours - 1)}, '{}', ${link})
    `;
    return id;
  };
  const video = async (
    creatorId: string,
    hours: number | null,
    {
      link = 'ok' as LinkStatus,
      short = false,
      dueIn = 1,
      game = 'cozy' as string | null,
      broadcast = null as 'announced' | 'live' | null,
    } = {},
  ) => {
    const id = newId();
    const channelId = `UC${creatorId.replaceAll('-', '').slice(0, 22)}`;
    await db.sql`
      INSERT INTO videos (creator_id, platform, platform_channel_id, platform_video_id, game_id,
                          title, published_at, evidence, link_status, is_short, links_due_at)
      VALUES (${creatorId}, 'youtube', ${channelId}, ${id},
              (SELECT id FROM games WHERE slug = ${game}), 'Part 1',
              ${hours === null ? null : ago(hours)}, '{}', ${link}, ${short}, ${ago(-dueIn)})
    `;
    if (broadcast) {
      await db.sql`
        INSERT INTO websub_subscriptions (creator_id, channel_id) VALUES (${creatorId}, ${channelId})
        ON CONFLICT DO NOTHING
      `;
      await db.sql`
        INSERT INTO youtube_broadcasts (platform_video_id, channel_id, started_at, checked_at,
                                        next_check_at)
        VALUES (${id}, ${channelId}, ${broadcast === 'live' ? ago(1) : null}, ${NOW}, ${NOW})
      `;
    }
    return id;
  };
  const listed = async (creatorId: string, page: { skip?: number; limit?: number } = {}) => {
    const { items, more } = await creatorContent(sql, { creatorId, now: NOW, limit: 10, ...page });
    return { ids: items.map(({ id }) => id), more, items };
  };

  it('is their streams and videos together, the newest first, and nobody else’s', async () => {
    const [maya, alex] = [await streamer(), await streamer()];
    const older = await video(maya, 30);
    const undated = await video(maya, null);
    const newest = await stream(maya, 2);
    const between = await video(maya, 10, { game: null });
    await stream(alex, 1);
    const { ids, items, more } = await listed(maya);
    expect(ids).toEqual([newest, between, older, undated]);
    expect(more).toBe(false);
    expect(items[0]).toEqual({
      ...{ platform: 'twitch', id: newest, title: 'Night one', at: ago(2), live: false },
      ...{ game: { slug: 'horror', title: 'Horror game' }, link: 'working', sales: 0 },
    });
    expect(items[1]).toEqual({
      ...{ platform: 'youtube', id: between, title: 'Part 1', at: ago(10), live: false },
      ...{ game: null, link: 'working', sales: 0 },
    });
    expect(items[3]).toMatchObject({ at: null, game: { slug: 'cozy' } });
    expect(await listed(await streamer())).toEqual({ ids: [], items: [], more: false });
  });

  it('begins with what is on now, also a stream on YouTube that was announced long ago', async () => {
    const maya = await streamer();
    const upload = await video(maya, 1);
    const onYouTube = await video(maya, 90, { broadcast: 'live' });
    const announced = await video(maya, 80, { broadcast: 'announced' });
    const onTwitch = await stream(maya, 3, { live: true });
    const { ids, items } = await listed(maya);
    expect(ids).toEqual([onTwitch, onYouTube, upload, announced]);
    expect(items.map(({ live }) => live)).toEqual([true, true, false, false]);
  });

  it('says of each one what we know of its link', async () => {
    const maya = await streamer();
    await stream(maya, 1, { live: true, link: 'unknown' });
    await stream(maya, 2, { link: 'missing' });
    await stream(maya, 3, { link: 'fixed' });
    await video(maya, 4, { link: 'unknown', dueIn: -1 });
    await video(maya, 5, { link: 'missing' });
    await video(maya, 6, { link: 'missing', dueIn: 0 });
    await video(maya, 7, { link: 'ok', dueIn: -1 });
    await video(maya, 8, { short: true, link: 'unknown' });
    const { items } = await listed(maya);
    expect(items.map(({ link }) => link)).toEqual([
      ...['checking', 'missing', 'working'],
      ...['checking', 'missing', 'checking', 'working', 'code_only'],
    ]);
  });

  it('goes on where a page ended, and says when there is no more', async () => {
    const maya = await streamer();
    const ids = [];
    for (const hours of [1, 2, 3, 4, 5]) ids.push(await video(maya, hours));
    expect(await listed(maya, { limit: 2 })).toMatchObject({ ids: ids.slice(0, 2), more: true });
    expect(await listed(maya, { limit: 2, skip: 2 })).toMatchObject({
      ...{ ids: ids.slice(2, 4), more: true },
    });
    expect(await listed(maya, { limit: 3, skip: 2 })).toMatchObject({
      ...{ ids: ids.slice(2), more: false },
    });
    expect(await listed(maya, { skip: 5 })).toMatchObject({ ids: [], more: false });
  });

  describe('and the sales that came from it', () => {
    let sellers = 0;
    const seller = () => seedStreamer(db.sql, `sells_${(sellers += 1)}`);
    /** How many each of these has. */
    const counted = async (creatorId: string, ids: readonly string[]) => {
      const { items } = await creatorContent(sql, { creatorId, now: NOW, limit: 20 });
      return ids.map((id) => items.find((item) => item.id === id)?.sales);
    };

    it('are those with its own link, and for a stream those paid while it was on', async () => {
      const { creatorId, code } = await seller();
      // On from 10 until 9 hours ago, and from 3 hours ago until 2.
      const [early, late] = [await stream(creatorId, 10), await stream(creatorId, 3)];
      const guide = await video(creatorId, 40);
      const paid = (hours: number, trackingTag?: string) =>
        seedSale(db.sql, { code, at: ago(hours), ...(trackingTag ? { trackingTag } : {}) });
      const counts = () => counted(creatorId, [early, late, guide]);

      await paid(10);
      await paid(9.5, 'panel');
      // Until an hour after its end, and not from then on.
      await paid(8.01);
      expect(await counts()).toEqual([3, 0, 0]);
      await paid(8);
      await paid(10.01);
      expect(await counts()).toEqual([3, 0, 0]);
      // Its own link says more than the time.
      await paid(2.5, guide);
      await paid(30, late);
      expect(await counts()).toEqual([3, 1, 1]);
      await paid(2.5);
      expect(await counts()).toEqual([3, 2, 1]);
    });

    it('are of one stream only, the later one, when two were on within the hour', async () => {
      const { creatorId, code } = await seller();
      const [first, second] = [await stream(creatorId, 5), await stream(creatorId, 3.5)];
      // The first ended 4 hours ago, so its hour runs into the second.
      await seedSale(db.sql, { code, at: ago(3.6) });
      await seedSale(db.sql, { code, at: ago(3.4) });
      expect(await counted(creatorId, [first, second])).toEqual([1, 1]);
      // One that is on has everything since it began.
      const live = await stream(creatorId, 1, { live: true });
      await seedSale(db.sql, { code, at: ago(0.1) });
      expect(await counted(creatorId, [second, live])).toEqual([1, 1]);
    });

    it('count while they stand, once each, and never with somebody else’s', async () => {
      const [maya, alex] = [await seller(), await seller()];
      const recruit = await seedStreamer(db.sql, 'sells_for_maya', { invitedBy: maya });
      const id = await stream(maya.creatorId, 5);
      const counts = async () => (await counted(maya.creatorId, [id]))[0];
      const at = ago(4.5);
      const sold = await seedSale(db.sql, { code: maya.code, at });
      await seedBoost(db.sql, sold);
      expect(await counts()).toBe(1);
      // Others sold at the same time: she has a share in one of those sales, and none in the other.
      await seedSale(db.sql, { code: recruit.code, at });
      await seedSale(db.sql, { code: alex.code, at, trackingTag: id });
      expect(await counts()).toBe(1);
      await seedTakenBack(db.sql, sold, 'refund', ago(1));
      expect(await counts()).toBe(0);
    });
  });

  it('knows a video of theirs from anybody else’s', async () => {
    const [maya, alex] = [await streamer(), await streamer()];
    const videoId = await video(maya, 1);
    const streamId = await stream(maya, 1);
    expect(await listsVideo(sql, { creatorId: maya, videoId })).toBe(true);
    expect(await listsVideo(sql, { creatorId: alex, videoId })).toBe(false);
    expect(await listsVideo(sql, { creatorId: maya, videoId: streamId })).toBe(false);
  });
});
