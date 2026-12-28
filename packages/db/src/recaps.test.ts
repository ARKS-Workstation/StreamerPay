import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { contentSales } from './content-sales';
import { seedStreamer, type SeededStreamer } from './fixtures';
import { placeHold } from './holds';
import { seedBoost, seedSale, seedTakenBack } from './money-fixtures';
import { makeStreamRecap, makeVideoRecaps, streamerRecaps } from './recaps';
import { dueFollowups } from './streams';
import { useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-05-10T22:00:00Z');
const MINUTE = 60_000;
const HOUR = 60;
const DAY = 24 * HOUR;
/** So many minutes after `NOW`; before it, for fewer than none. */
const at = (minutes: number) => new Date(NOW.getTime() + minutes * MINUTE);

/** The recap after a stream or a video (plan 9.10, T42, P31), as the application role. */
describe('the recap', () => {
  const db = useMigratedDatabase();
  let sql: postgres.Sql;
  let made = 0;

  beforeAll(() => {
    sql = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(() => sql.end({ timeout: 5 }));
  beforeEach(async () => {
    await db.sql`UPDATE creators SET status = 'closed'`;
    await db.sql`UPDATE games SET status = 'announced'`;
    await db.sql`
      UPDATE games SET status = 'on_sale', notify_closed_at = ${at(-90 * DAY)} WHERE slug = 'horror'
    `;
  });

  const streamer = async () => {
    const one = await seedStreamer(db.sql, `recap_${(made += 1)}`);
    await db.sql`UPDATE creators SET created_at = ${at(-80 * DAY)} WHERE id = ${one.creatorId}`;
    return one;
  };
  /** A stream from one minute to another, with its follow-up as the detector leaves it. */
  const stream = async (
    { creatorId }: SeededStreamer,
    [from, until]: readonly [number, number | null],
    {
      game = 'horror' as string | null,
      title = 'Night one' as string | null,
      seen = [] as string[],
    } = {},
  ) => {
    const id = `recap-${(made += 1)}`;
    const reasons = seen.map((slug) => ({ by: 'category', game: slug, at: at(from) }));
    const [row] = await db.sql<{ streamId: string }[]>`
      INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id, game_id,
                           title, started_at, ended_at, evidence)
      VALUES (${creatorId}, 'twitch', '77', ${id}, (SELECT id FROM games WHERE slug = ${game}),
              ${title}, ${at(from)}, ${until === null ? null : at(until)},
              ${db.sql.json({ seen: reasons })})
      RETURNING id AS "streamId"
    `;
    const streamId = row?.streamId ?? '';
    if (until !== null) {
      await db.sql`
        INSERT INTO stream_followups (stream_id, kind, due_at)
        VALUES (${streamId}, 'recap', ${at(until + HOUR)})
      `;
    }
    return { id, streamId };
  };
  const video = async (
    { creatorId }: SeededStreamer,
    published: number,
    { game = 'horror', link = 'ok', looks = 1, short = false, by = 'title' } = {},
  ) => {
    const id = `recapv-${(made += 1)}`;
    await db.sql`
      INSERT INTO videos (creator_id, platform, platform_channel_id, platform_video_id, game_id,
                          title, published_at, evidence, link_status, links_looks, is_short)
      VALUES (${creatorId}, 'youtube', ${`UC${'r'.repeat(22)}`}, ${id},
              (SELECT id FROM games WHERE slug = ${game}), 'Part one', ${at(published)},
              ${db.sql.json({ seen: [{ by, at: at(published) }] })}, ${link}, ${looks}, ${short})
    `;
    return id;
  };
  const sale = ({ code }: SeededStreamer, minute: number, tag?: string) =>
    seedSale(db.sql, { code, at: at(minute), ...(tag ? { trackingTag: tag } : {}) });

  /** What the job does with the streams that are due by this minute. */
  const makeDue = async (minute = 0) => {
    const due = await dueFollowups(sql, { kind: 'recap', now: at(minute), limit: 100 });
    let recaps = 0;
    for (const streamId of due) {
      if (await makeStreamRecap(sql, { streamId, now: at(minute) })) recaps += 1;
    }
    return recaps;
  };
  const latest = async ({ creatorId }: SeededStreamer, minute = 0) =>
    (await streamerRecaps(sql, { creatorId, now: at(minute) }, { latest: true }))[0] ?? null;
  const of = async ({ creatorId }: SeededStreamer, ...ids: string[]) =>
    streamerRecaps(sql, { creatorId, now: NOW }, { ids });
  const mailUntil = async ({ creatorId }: SeededStreamer) => {
    const rows = await db.sql<{ until: Date | null }[]>`
      SELECT mail_until AS until FROM recaps WHERE creator_id = ${creatorId} ORDER BY made_at, id
    `;
    return rows.map(({ until }) => until);
  };

  describe('of a stream', () => {
    it('is made an hour after its end, once, and an email may tell of it for two days', async () => {
      const maya = await streamer();
      const { id, streamId } = await stream(maya, [-4 * HOUR, -HOUR]);
      expect(await makeDue(-0.1)).toBe(0);
      expect(await latest(maya)).toBeNull();
      const twice = [makeDue(), makeStreamRecap(sql, { streamId, now: NOW })];
      expect((await Promise.all(twice)).map(Number).reduce((a, b) => a + b)).toBe(1);
      expect(await makeDue(5)).toBe(0);
      expect(await latest(maya)).toEqual({
        ...{ platform: 'twitch', id, title: 'Night one', at: at(-4 * HOUR), sales: 0, cents: 0n },
        ...{ pendingCents: 0n, heldCents: 0n, later: 0, average: null },
      });
      expect(await mailUntil(maya)).toEqual([at(2 * DAY)]);
    });

    it('counts the sales from its beginning to an hour after its end, and those of its own link', async () => {
      const maya = await streamer();
      const { id } = await stream(maya, [-4 * HOUR, -HOUR]);
      await stream(maya, [-30 * HOUR, -28 * HOUR]);
      await sale(maya, -4 * HOUR - 1);
      for (const minute of [-4 * HOUR, -2 * HOUR, -1]) await sale(maya, minute);
      // Too late for the recap, and one of them says that it is from this stream all the same.
      await sale(maya, 0);
      await sale(maya, 5, id);
      await makeDue();
      const [recap] = await streamerRecaps(
        sql,
        { creatorId: maya.creatorId, now: at(10) },
        { ids: [id] },
      );
      expect(recap).toMatchObject({ sales: 3, cents: 2286n, pendingCents: 2286n, later: 1 });
      // The Content page counts all of its sales, whenever they came.
      const [{ count } = { count: 0 }] = await sql<{ count: number }[]>`
        WITH ${contentSales(sql, maya.creatorId)}
        SELECT count(*)::int AS count FROM content_sales WHERE content_id = ${id}
      `;
      expect(count).toBe(4);
    });

    it('leaves out what was taken back, and says what is on hold and what has cleared', async () => {
      const maya = await streamer();
      const from = -20 * DAY;
      const { id } = await stream(maya, [from, from + 3 * HOUR]);
      const cleared = await sale(maya, from + 1);
      await seedBoost(db.sql, cleared);
      await seedTakenBack(db.sql, await sale(maya, from + 2), 'refund', at(from + DAY));
      const held = await sale(maya, from + 3);
      await db.sql.begin((tx) =>
        placeHold(
          tx,
          { orderId: held.orderId },
          { reason: 'fraud_review', actor: 'system:test', now: at(from + DAY) },
        ),
      );
      await makeDue();
      // Without the boost, which came later.
      expect(await of(maya, id)).toMatchObject([
        { sales: 2, cents: 1524n, pendingCents: 0n, heldCents: 762n },
      ]);
      // It was long ago by then, so no email tells of it.
      expect(await mailUntil(maya)).toEqual([null]);
    });

    it('is compared with the five streams before it, each by the sales in the same time', async () => {
      const maya = await streamer();
      const night = (back: number) => [-back * DAY, -back * DAY + 2 * HOUR] as const;
      const streams = [];
      for (const back of [10, 9, 8, 7, 6, 5, 4]) streams.push(await stream(maya, night(back)));
      // The first of all is not among the last five. One sold a week after it ended.
      for (const back of [10, 10, 9, 9, 9, 7, 4]) await sale(maya, -back * DAY + 30);
      await sale(maya, -DAY, streams[1]?.id);
      await makeDue();
      const ids = streams.map(({ id }) => id);
      const recaps = await of(maya, ...ids);
      expect(recaps.map(({ id }) => id)).toEqual([...ids].reverse());
      expect(recaps.map(({ sales }) => sales)).toEqual([1, 0, 0, 1, 0, 3, 2]);
      // Six sales of $7.62 over five streams, then four of them, and two over the only one.
      expect(recaps[1]?.average).toEqual({ streams: 5, sales: 1.2, cents: 914n });
      expect(recaps[0]?.average).toEqual({ streams: 5, sales: 0.8, cents: 610n });
      expect(recaps[5]?.average).toEqual({ streams: 1, sales: 2, cents: 1524n });
      expect(recaps[6]?.average).toBeNull();
    });

    it('is only made for a game that could be bought by then', async () => {
      const maya = await streamer();
      await stream(maya, [-5 * HOUR, -4 * HOUR], { game: 'cozy' });
      await stream(maya, [-95 * DAY, -95 * DAY + HOUR]);
      expect(await makeDue()).toBe(0);
      expect(await latest(maya)).toBeNull();
      // Their code in the title says nothing of the game, and any can be bought with it.
      const { id } = await stream(maya, [-3 * HOUR, -2 * HOUR], { game: null, title: null });
      expect(await makeDue()).toBe(1);
      expect(await latest(maya)).toMatchObject({ id, title: null, average: null });
    });

    it('is made for a stream that went on to a game nobody can buy yet', async () => {
      const maya = await streamer();
      const both = await stream(maya, [-5 * HOUR, -4 * HOUR], {
        ...{ game: 'cozy', seen: ['horror', 'cozy'] },
      });
      await sale(maya, -5 * HOUR + 10);
      await stream(maya, [-3 * HOUR, -2 * HOUR], { game: 'cozy', seen: ['cozy'] });
      expect(await makeDue()).toBe(1);
      expect(await of(maya, both.id)).toMatchObject([{ sales: 1, cents: 762n }]);
    });

    it('is made for the stream on which its game went on sale, with what that sold', async () => {
      const maya = await streamer();
      const launched = (minute: number) => db.sql`
        UPDATE games SET status = 'on_sale', notify_closed_at = ${at(minute)} WHERE slug = 'cozy'
      `;
      const { id } = await stream(maya, [-5 * HOUR, -HOUR], { game: 'cozy' });
      // One that was over when the game came out could not sell it.
      await stream(maya, [-9 * HOUR, -8 * HOUR], { game: 'cozy' });
      await launched(-4 * HOUR);
      for (const minute of [-3 * HOUR, -2 * HOUR]) await sale(maya, minute);
      expect(await makeDue()).toBe(1);
      expect(await latest(maya)).toMatchObject({ id, sales: 2, cents: 1524n, average: null });
      // It is one of the streams that the next one is compared with.
      const next = await stream(maya, [30, 90], { game: 'cozy' });
      await makeDue(3 * HOUR);
      expect(await latest(maya, 3 * HOUR)).toMatchObject({
        ...{ id: next.id, sales: 0, average: { streams: 1, sales: 2, cents: 1524n } },
      });
    });

    it('is on Home until the next stream begins, whatever that is about', async () => {
      const maya = await streamer();
      const first = await stream(maya, [-6 * HOUR, -4 * HOUR]);
      await makeDue();
      expect(await latest(maya)).toMatchObject({ id: first.id });
      const second = await stream(maya, [-30, null]);
      expect(await latest(maya)).toBeNull();
      // It stays on the row of its stream.
      expect(await of(maya, first.id)).toHaveLength(1);
      await db.sql`UPDATE streams SET ended_at = ${NOW} WHERE id = ${second.streamId}`;
      await db.sql`
        INSERT INTO stream_followups (stream_id, kind, due_at)
        VALUES (${second.streamId}, 'recap', ${at(HOUR)})
      `;
      await makeDue(HOUR);
      expect(await latest(maya, HOUR)).toMatchObject({ id: second.id, average: { streams: 1 } });
      expect(await latest(await streamer())).toBeNull();
    });
  });

  describe('of a video', () => {
    it('is made once the first looks at its description are over, with its sales so far', async () => {
      const maya = await streamer();
      const id = await video(maya, -HOUR, { link: 'missing', looks: 3 });
      expect(await makeVideoRecaps(sql, NOW)).toBe(0);
      await db.sql`UPDATE videos SET links_looks = 4 WHERE platform_video_id = ${id}`;
      const looks = await Promise.all([1, 2, 3].map(() => makeVideoRecaps(sql, NOW)));
      expect(looks.reduce((sum, count) => sum + count, 0)).toBe(1);
      const working = await video(maya, -30);
      await stream(maya, [-3 * DAY, -3 * DAY + HOUR]);
      expect(await makeVideoRecaps(sql, NOW)).toBe(1);
      expect(await makeVideoRecaps(sql, at(5))).toBe(0);
      await sale(maya, -10, working);
      await sale(maya, -10, id);
      expect(await latest(maya)).toEqual({
        ...{ platform: 'youtube', id: working, title: 'Part one', at: at(-30), sales: 1 },
        ...{ cents: 762n, pendingCents: 762n, heldCents: 0n, later: 0, average: null },
      });
      expect(await mailUntil(maya)).toEqual([at(2 * DAY), at(2 * DAY)]);
    });

    it('is not made for a Short, one we are not sure of, one still on, or an old one', async () => {
      const [maya, fresh] = [await streamer(), await streamer()];
      await video(maya, -HOUR, { short: true, link: 'unknown', looks: 9 });
      await video(maya, -HOUR, { by: 'played', link: 'missing', looks: 9 });
      await video(maya, HOUR);
      await video(maya, -3 * DAY);
      await video(maya, -HOUR, { game: 'cozy' });
      const live = await video(maya, -HOUR);
      const channel = `UC${'r'.repeat(22)}`;
      await db.sql`
        INSERT INTO websub_subscriptions (creator_id, channel_id) VALUES (${maya.creatorId}, ${channel})
      `;
      await db.sql`
        INSERT INTO youtube_broadcasts (platform_video_id, channel_id, started_at, checked_at,
                                        next_check_at)
        VALUES (${live}, ${channel}, ${at(-HOUR)}, ${NOW}, ${NOW})
      `;
      // From before they had an account.
      await db.sql`UPDATE creators SET created_at = ${at(-30)} WHERE id = ${fresh.creatorId}`;
      await video(fresh, -HOUR);
      expect(await makeVideoRecaps(sql, NOW)).toBe(0);
      await db.sql`DELETE FROM youtube_broadcasts`;
      expect(await makeVideoRecaps(sql, NOW)).toBe(1);
      expect(await latest(maya)).toMatchObject({ id: live });
    });
  });

  it('goes with its stream or its video, and is nobody else’s', async () => {
    const [maya, alex] = [await streamer(), await streamer()];
    const { id, streamId } = await stream(maya, [-4 * HOUR, -2 * HOUR]);
    await makeDue();
    expect(await of(alex, id)).toEqual([]);
    await db.sql`DELETE FROM streams WHERE id = ${streamId}`;
    expect(await mailUntil(maya)).toEqual([]);
  });
});
