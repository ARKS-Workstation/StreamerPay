import type { LinkLook } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { seedCreator, useMigratedDatabase } from './test-helpers';
import { dueLinkChecks, recordLinkLook } from './video-links';
import { recordVideo, registerVideo, videoGone, type VideoFacts } from './videos';
import { forgetYouTubeChannel, watchYouTubeChannel } from './websub';

const NOW = new Date('2026-12-24T18:00:00Z');
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
const DAY = 1440;

/** The links under our videos (plan 10.2, 10.4, 10.5), as the application role. */
describe('the links under our videos', () => {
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
    await db.sql`UPDATE games SET stream_names = ARRAY['NightShift'] WHERE slug = 'horror'`;
  });
  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  const newId = (length: number) => {
    made += 1;
    return String(8_200_000 + made).padStart(length, 'w');
  };
  const newChannel = async (of: string) => {
    const id = `UC${newId(22)}`;
    await sql.begin((tx) => watchYouTubeChannel(tx, { creatorId: of, channelId: id, now: NOW }));
    return id;
  };
  beforeEach(async () => {
    await db.sql`DELETE FROM videos`;
    ({ creatorId } = await seedCreator(db.sql, `links_${newId(8)}`));
    channelId = await newChannel(creatorId);
  });

  const video = (given: Partial<VideoFacts> = {}): VideoFacts => ({
    ...{ id: newId(11), channelId, title: 'NightShift, part 1', description: '', tags: [] },
    ...{ publishedAt: minutes(-60), durationSeconds: 724, isPublic: true },
    ...{ broadcast: 'none', scheduledStartAt: null, startedAt: null, endedAt: null },
    ...given,
  });
  const due = async (now: Date, limit = 50) =>
    (await dueLinkChecks(sql, { now, limit })).map(({ videoId }) => videoId);
  const look = (videoId: string, found: LinkLook['found'], at: Date) =>
    recordLinkLook(sql, {
      videoId,
      look: found === 'short' ? { found, codeInText: true } : { found },
      at,
    });
  const rowOf = async (id: string) => {
    const [row] = await db.sql`
      SELECT link_status AS status, is_short AS short, code_in_text AS code, links_looks AS looks,
             links_due_at AS due
      FROM videos WHERE platform_video_id = ${id}
    `;
    return row;
  };

  it('are due at once under a new video, with whom they are to sell for', async () => {
    await db.sql`
      INSERT INTO creator_codes (creator_id, code, is_primary) VALUES (${creatorId}, 'mossy2', false)
    `;
    const [creator] = await db.sql<{ handle: string }[]>`
      SELECT handle FROM creators WHERE id = ${creatorId}
    `;
    const codes = await db.sql<{ code: string }[]>`
      SELECT code FROM creator_codes WHERE creator_id = ${creatorId} ORDER BY code
    `;
    const one = video();
    await recordVideo(sql, one, NOW);
    expect(await dueLinkChecks(sql, { now: minutes(-1), limit: 50 })).toEqual([]);
    expect(codes.map(({ code }) => code)).toContain('MOSSY2');
    expect(await dueLinkChecks(sql, { now: NOW, limit: 50 })).toEqual([
      {
        ...{ videoId: one.id, channelId },
        streamer: { codes: codes.map(({ code }) => code), handle: creator?.handle },
      },
    ]);
    // Nothing said of them until somebody has looked.
    expect(await rowOf(one.id)).toEqual({
      ...{ status: 'unknown', short: false, code: null, looks: 0, due: NOW },
    });
  });

  it('take turns between streamers, so that one who edits every old video holds up nobody', async () => {
    const old = [];
    for (let n = 0; n < 5; n += 1) {
      const one = video();
      await recordVideo(sql, one, minutes(n));
      old.push(one.id);
    }
    const { creatorId: other } = await seedCreator(db.sql, `links_${newId(8)}`);
    const fresh = video({ channelId: await newChannel(other) });
    await recordVideo(sql, fresh, minutes(6));
    expect(await due(minutes(10), 3)).toEqual([old[0], fresh.id, old[1]]);
  });

  it('make nobody active while their stream is only announced', async () => {
    const activated = async () => {
      const [row] = await db.sql<{ at: Date | null }[]>`
        SELECT activated_at AS at FROM creators WHERE id = ${creatorId}
      `;
      return row?.at ?? null;
    };
    // Called off before anybody could see it.
    const off = video({ broadcast: 'upcoming', scheduledStartAt: minutes(30), publishedAt: NOW });
    await recordVideo(sql, off, NOW);
    expect(await look(off.id, 'link', NOW)).toMatchObject({ status: 'ok' });
    await videoGone(sql, { channelId, videoId: off.id, at: minutes(5) });
    expect(await activated()).toBeNull();

    // Once one begins, what is under it counts.
    const room = video({ broadcast: 'upcoming', scheduledStartAt: minutes(60), publishedAt: NOW });
    await recordVideo(sql, room, NOW);
    await look(room.id, 'link', NOW);
    expect(await due(minutes(61))).toEqual([]);
    await recordVideo(sql, { ...room, broadcast: 'live', startedAt: minutes(60) }, minutes(61));
    expect(await due(minutes(61))).toEqual([room.id]);
    await look(room.id, 'link', minutes(61));
    expect(await activated()).toEqual(minutes(61));
  });

  it('are looked at again under a stream that was over before we saw it on', async () => {
    const room = video({ broadcast: 'upcoming', scheduledStartAt: minutes(60), publishedAt: NOW });
    await recordVideo(sql, room, NOW);
    await look(room.id, 'link', NOW);
    const over = { broadcast: 'none', startedAt: minutes(60), endedAt: minutes(90) } as const;
    await recordVideo(sql, { ...room, ...over }, minutes(95));
    expect(await due(minutes(95))).toEqual([room.id]);
  });

  it('go on as they were when a stream begins in the middle of the quick looks', async () => {
    const room = video({ broadcast: 'upcoming', scheduledStartAt: minutes(8), publishedAt: NOW });
    await recordVideo(sql, room, NOW);
    await look(room.id, 'none', NOW);
    await look(room.id, 'none', minutes(5));
    const next = { looks: 2, due: minutes(15) };
    expect(await rowOf(room.id)).toMatchObject(next);
    await recordVideo(sql, { ...room, broadcast: 'live', startedAt: minutes(8) }, minutes(9));
    expect(await rowOf(room.id)).toMatchObject(next);
  });

  it('are looked at the longest due first, and only on channels we watch', async () => {
    const [late, later, latest] = [video(), video(), video()];
    await recordVideo(sql, later, minutes(1));
    await recordVideo(sql, late, NOW);
    await recordVideo(sql, latest, minutes(2));
    expect(await due(minutes(5))).toEqual([late.id, later.id, latest.id]);
    expect(await due(minutes(5), 2)).toEqual([late.id, later.id]);
    await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${creatorId}`;
    expect(await due(minutes(5))).toEqual([]);
    // A streamer who is suspended still has their link there or not.
    await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${creatorId}`;
    expect(await due(minutes(5))).toHaveLength(3);
    await sql.begin((tx) => forgetYouTubeChannel(tx, { channelId, now: NOW }));
    // One that was left behind could never be put down as looked at.
    await db.sql`
      INSERT INTO videos (creator_id, platform, platform_channel_id, platform_video_id, evidence)
      VALUES (${creatorId}, 'youtube', ${channelId}, 'l3ftBehind2', '{}')
    `;
    expect(await due(new Date(Date.now() + DAY * 60_000))).toEqual([]);
  });

  it('go from missing to fixed, and are looked at again when they are due', async () => {
    const one = video();
    await recordVideo(sql, one, NOW);
    expect(await look(one.id, 'none', minutes(1))).toEqual({
      ...{ isShort: false, status: 'missing', codeInText: null, looks: 1 },
    });
    expect(await rowOf(one.id)).toMatchObject({ status: 'missing', looks: 1, due: minutes(6) });
    expect([await due(minutes(5)), await due(minutes(6))]).toEqual([[], [one.id]]);
    await look(one.id, 'link', minutes(7));
    expect(await rowOf(one.id)).toEqual({
      ...{ status: 'fixed', short: false, code: null, looks: 0, due: minutes(7 + 20 * DAY) },
    });
  });

  it('make their streamer active once one sells for them (10.3)', async () => {
    const active = async () => {
      const [creator] = await db.sql<{ since: Date | null }[]>`
        SELECT activated_at AS since FROM creators WHERE id = ${creatorId}
      `;
      const events = await db.sql<{ event: string; at: Date; source: string }[]>`
        SELECT event, occurred_at AS at, source FROM funnel_events WHERE subject_id = ${creatorId}
      `;
      return { since: creator?.since, events: [...events] };
    };
    const [one, two] = [video(), video()];
    await recordVideo(sql, one, NOW);
    await recordVideo(sql, two, NOW);
    // A Short with their code in its words has no link anyone can press (10.5).
    await look(two.id, 'short', NOW);
    for (const [found, minute] of [
      ['none', 0],
      ['silence', 5],
      ['nothing', 60],
    ] as const) {
      await look(one.id, found, minutes(minute));
      expect(await active(), found).toEqual({ since: null, events: [] });
    }
    // Not while they are suspended: a later look finds it again.
    await db.sql`UPDATE creators SET status = 'suspended' WHERE id = ${creatorId}`;
    await look(one.id, 'link', minutes(DAY));
    expect(await active()).toEqual({ since: null, events: [] });
    await db.sql`UPDATE creators SET status = 'active' WHERE id = ${creatorId}`;
    await look(one.id, 'link', minutes(30 * DAY));
    const since = minutes(30 * DAY);
    const events = [{ event: 'creator.activated', at: since, source: 'link_check' }];
    expect(await active()).toEqual({ since, events });
    await look(two.id, 'link', minutes(60 * DAY));
    expect(await active()).toEqual({ since, events });
  });

  it('are due at once after an edit, and the looks are counted anew', async () => {
    const one = video();
    await recordVideo(sql, one, NOW);
    for (const at of [1, 6, 16, 36]) await look(one.id, 'none', minutes(at));
    expect(await rowOf(one.id)).toMatchObject({ looks: 4, due: minutes(36 + DAY) });
    // Looked up for another reason: nothing says that its words are others.
    await recordVideo(sql, one, minutes(40));
    expect(await rowOf(one.id)).toMatchObject({ looks: 4, due: minutes(36 + DAY) });
    await recordVideo(sql, one, minutes(50), { edited: true });
    expect(await rowOf(one.id)).toMatchObject({ status: 'missing', looks: 0, due: minutes(50) });
    await look(one.id, 'none', minutes(51));
    expect(await rowOf(one.id)).toMatchObject({ looks: 1, due: minutes(56) });
    // An edit whose look-up is written after a later one.
    await recordVideo(sql, one, minutes(60));
    await recordVideo(sql, { ...one, title: 'Before' }, minutes(59), { edited: true });
    expect(await rowOf(one.id)).toMatchObject({ looks: 0, due: minutes(59) });
    const [title] = await db.sql`SELECT title FROM videos WHERE platform_video_id = ${one.id}`;
    expect(title?.title).toBe('NightShift, part 1');
  });

  it('are due once YouTube says how long the video is', async () => {
    const one = video({ durationSeconds: null });
    await recordVideo(sql, one, NOW);
    await look(one.id, 'nothing', minutes(1));
    expect(await rowOf(one.id)).toMatchObject({ status: 'unknown', looks: 1, due: minutes(6) });
    await recordVideo(sql, one, minutes(2));
    expect(await rowOf(one.id)).toMatchObject({ looks: 1, due: minutes(6) });
    await recordVideo(sql, { ...one, durationSeconds: 45 }, minutes(3));
    expect(await rowOf(one.id)).toMatchObject({ looks: 0, due: minutes(3) });
    // Its streamer naming a game for it changes nothing about its links.
    await look(one.id, 'short', minutes(4));
    const registered = { ...one, durationSeconds: 45 };
    await registerVideo(sql, { creatorId, video: registered, game: 'horror', at: minutes(5) });
    expect(await rowOf(one.id)).toMatchObject({ due: minutes(4 + 20 * DAY) });
  });

  it('take no answer from before an edit, nor two from looks at the same time', async () => {
    const one = video();
    await recordVideo(sql, one, NOW);
    // The description was fetched, then edited, and only then judged.
    await recordVideo(sql, one, minutes(2), { edited: true });
    expect(await look(one.id, 'none', minutes(1))).toBeNull();
    expect(await rowOf(one.id)).toMatchObject({ status: 'unknown', due: minutes(2) });
    const twice = await Promise.all([
      look(one.id, 'silence', minutes(3)),
      look(one.id, 'silence', minutes(3)),
      look(one.id, 'silence', minutes(4)),
    ]);
    expect(twice.filter((after) => after !== null)).toHaveLength(1);
    expect(await rowOf(one.id)).toMatchObject({ status: 'unknown', looks: 1 });
    expect(await look('n0suchV1de0', 'link', NOW)).toBeNull();
  });

  it('wait for an edit that is being written, and then leave it alone', async () => {
    const one = video();
    await recordVideo(sql, one, NOW);
    let looking: ReturnType<typeof look> | undefined;
    await db.sql.begin(async (tx) => {
      await tx`
        UPDATE videos SET links_due_at = ${minutes(5)} WHERE platform_video_id = ${one.id}
      `;
      looking = look(one.id, 'none', minutes(1));
      const waits = () => db.sql`
        SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
      `;
      while ((await waits()).length === 0) await new Promise((next) => setTimeout(next, 5));
    });
    expect(await looking).toBeNull();
    expect(await rowOf(one.id)).toMatchObject({ status: 'unknown', looks: 0, due: minutes(5) });
  });

  it('are never missing under a Short, and nobody can write that they are', async () => {
    const one = video({ durationSeconds: 45 });
    await recordVideo(sql, one, NOW);
    await look(one.id, 'none', minutes(1));
    await look(one.id, 'short', minutes(7));
    expect(await rowOf(one.id)).toEqual({
      ...{ status: 'unknown', short: true, code: true, looks: 0, due: minutes(7 + 20 * DAY) },
    });
    for (const status of ['missing', 'ok', 'fixed']) {
      await expect(
        sql`UPDATE videos SET link_status = ${status} WHERE platform_video_id = ${one.id}`,
      ).rejects.toThrow(/videos_short_links/);
    }
    await expect(
      sql`UPDATE videos SET is_short = false WHERE platform_video_id = ${one.id}`,
    ).rejects.toThrow(/videos_short_links/);
  });
});
