import type { ChatCommand, LinkLook, StreamSignal } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { countCommand } from './chat';
import { issueCreatorCode } from './codes';
import { checkEndedStreams } from './creator-activation';
import { watchTwitchChannel } from './eventsub';
import { linkWorked, missingLinks, type MissingLink } from './missing-links';
import { streamEnded, streamListed, twitchLiveStatus } from './streams';
import { atOnce, seedCreator, someoneWaits, useMigratedDatabase } from './test-helpers';
import { recordLinkLook } from './video-links';
import { recordVideo, registerVideo, type VideoFacts } from './videos';
import { recordVisit } from './visits';
import { watchYouTubeChannel } from './websub';

const EVENING = new Date('2026-12-24T18:00:00.000Z');
/** So many minutes into the evening. */
const at = (minutes: number) => new Date(EVENING.getTime() + minutes * 60_000);
const DAY = 1440;

/** Which links are missing, and until when (plan 10.4), as the application role. */
describe('missing links', () => {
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
    await sql?.end({ timeout: 5 });
  });

  const streamer = async () => {
    made += 1;
    const { creatorId } = await seedCreator(db.sql, `missing_${made}`);
    const [code] = await db.sql<{ id: string }[]>`
      INSERT INTO creator_codes (code, creator_id, is_primary)
      VALUES (${`MISSING${made}`}, ${creatorId}, true) RETURNING id
    `;
    const [twitchUserId, channelId] = [
      String(800_000 + made),
      `UC${String(made).padStart(22, 'm')}`,
    ];
    await sql.begin(async (tx) => {
      await watchTwitchChannel(tx, { creatorId, twitchUserId, now: EVENING });
      await watchYouTubeChannel(tx, { creatorId, channelId, now: EVENING });
    });
    return { creatorId, codeId: code?.id ?? '', twitchUserId, channelId };
  };
  type Streamer = Awaited<ReturnType<typeof streamer>>;

  /** A stream of theirs, what showed that it was ours, and from when on. */
  const streamed = async (
    { twitchUserId }: Streamer,
    {
      from = 0,
      to = 60,
      game = 'horror' as string | null,
      seen = [['category', from]] as [StreamSignal, number][],
    } = {},
  ) => {
    made += 1;
    const id = `99${made}`;
    for (const [by, minute] of seen) {
      const reason = { by, game: by === 'code' ? null : game };
      await streamListed(sql, {
        twitchUserId,
        stream: { id, startedAt: at(from) },
        seen: { title: `Night ${from}`, match: { game, reasons: [reason] }, at: at(minute) },
        now: at(from + 1),
      });
    }
    const known = await twitchLiveStatus(sql, twitchUserId);
    if (!known) throw new Error('the channel is not watched');
    await streamEnded(sql, { twitchUserId, streamId: id, at: at(to), known, others: [] });
    return id;
  };
  /** What the job does every minute. */
  const looked = (minute: number) => checkEndedStreams(sql, at(minute));

  /** A video of theirs that came out at this minute. */
  const published = async (
    { channelId }: Streamer,
    given: Partial<VideoFacts> = {},
    minute = 0,
  ) => {
    made += 1;
    const video: VideoFacts = {
      ...{ id: String(made).padStart(11, 'v'), channelId, isPublic: true },
      ...{ title: 'NightShift, part 1', description: '', tags: [], durationSeconds: 724 },
      ...{ publishedAt: at(minute), scheduledStartAt: null, startedAt: null, endedAt: null },
      ...{ broadcast: 'none' },
      ...given,
    };
    expect(await recordVideo(sql, video, at(minute))).not.toBeNull();
    return video;
  };
  const read = (videoId: string, look: LinkLook, minute: number) =>
    recordLinkLook(sql, { videoId, look, at: at(minute) });

  /** Somebody opens their link: each time another browser, unless it is said to be the same. */
  const opened = (
    { codeId }: Streamer,
    minute: number,
    { byStreamer = false, browser = 0, reload = false } = {},
  ) => {
    made += 1;
    const hash = String(browser || made).padStart(64, '0');
    return recordVisit(
      sql,
      {
        ...{ codeId, tag: null, gameSlug: 'horror', at: at(minute) },
        ...{ ip: { hash, keyVersion: 1 }, deviceHash: null, browserFamily: 'chrome' },
      },
      { isStreamer: byStreamer, ipHashes: [hash] },
      { knownBy: 'address', reload, windowSeconds: 1800 },
    );
  };

  /** Somebody types one of their chat commands, and their own bot asks for it, or another one. */
  const used = (
    { creatorId, codeId }: Streamer,
    minute: number,
    command: ChatCommand,
    verified = true,
  ) => countCommand(sql, { creatorId, codeId, command, verified, now: at(minute) });

  const linksOf = ({ creatorId }: Streamer, minute: number, limit = 10) =>
    missingLinks(sql, { creatorId, now: at(minute), limit });
  const missing = async (one: Streamer, minute: number, limit?: number) =>
    (await linksOf(one, minute, limit)).missing.map(({ id }) => id);
  const statusOf = async (id: string) => {
    const [row] = await db.sql<{ status: string; since: Date | null }[]>`
      SELECT link_status AS status, link_status_at AS since FROM streams
      WHERE platform_stream_id = ${id}
      UNION ALL
      SELECT link_status, link_status_at FROM videos WHERE platform_video_id = ${id}
    `;
    return row;
  };

  describe('of a stream', () => {
    it('that ended with nobody through the link, half an hour later', async () => {
      const one = await streamer();
      const id = await streamed(one, { from: 5, to: 60 });
      await looked(60);
      expect(await linksOf(one, 60)).toEqual({ missing: [], fixed: [] });
      await looked(89);
      expect(await missing(one, 89)).toEqual([]);
      await looked(90);
      expect(await statusOf(id)).toEqual({ status: 'missing', since: at(90) });
      const found: MissingLink = {
        ...{ platform: 'twitch', id, title: 'Night 5', game: 'horror' },
        ...{ at: at(5), checking: false },
      };
      expect(await linksOf(one, 90)).toEqual({ missing: [found], fixed: [] });
      // Nothing about it changes while nobody comes.
      await looked(200);
      expect(await statusOf(id)).toEqual({ status: 'missing', since: at(90) });
    });

    it.each([
      // Word of the end came late, so the first look does.
      [14, 44],
      [15, 15],
      [50, 50],
    ])('within the hour, when word of the end is %i minutes late', async (late, from) => {
      const one = await streamer();
      const id = await streamed(one);
      const from60 = async () => {
        for (let minute = late; ; minute += 1) {
          await looked(60 + minute);
          if ((await missing(one, 60 + minute)).includes(id)) return minute;
        }
      };
      expect(await from60()).toBe(from);
    });

    it('not when a viewer came through it, and until one does when nobody has', async () => {
      const one = await streamer();
      await opened(one, 30);
      const seen = await streamed(one);
      await looked(60);
      expect(await statusOf(seen)).toEqual({ status: 'ok', since: at(60) });
      expect(await linksOf(one, 60)).toEqual({ missing: [], fixed: [] });

      const other = await streamer();
      const first = await streamed(other);
      const second = await streamed(other, { from: 70, to: 130 });
      await looked(90);
      await looked(160);
      const third = await streamed(other, { from: 162, to: 168 });
      await opened(other, 170, { byStreamer: true });
      expect(await missing(other, 170)).toEqual([second]);
      await opened(other, 171);
      expect(await linksOf(other, 171)).toEqual({
        missing: [],
        fixed: expect.arrayContaining([first, second]) as string[],
      });
      // Of the third nothing was known yet. It was never without its link.
      expect(await statusOf(third)).toEqual({ status: 'unknown', since: null });
      // The second was looked at until two hours after its end, and proved by the visit.
      await looked(190);
      for (const id of [first, second]) {
        expect(await statusOf(id)).toEqual({ status: 'fixed', since: at(171) });
      }
      expect(await statusOf(third)).toEqual({ status: 'ok', since: at(190) });
      // It is said that they are fixed for a day.
      expect((await linksOf(other, 171 + DAY)).fixed).toEqual([]);
    });

    it('is put right by nobody’s visit but one to its streamer’s link', async () => {
      const [one, stranger] = [await streamer(), await streamer()];
      const [mine, theirs] = [await streamed(one), await streamed(stranger)];
      await looked(90);
      await opened(stranger, 95);
      expect(await missing(one, 95)).toEqual([mine]);
      expect(await linksOf(stranger, 95)).toEqual({ missing: [], fixed: [theirs] });
    });

    it('stays fixed by a viewer whose visit is no new one', async () => {
      const one = await streamer();
      await opened(one, -5, { browser: 7 });
      const id = await streamed(one);
      await looked(90);
      // Their page was open all the time, and now they come back to it.
      expect(await opened(one, 95, { browser: 7, reload: true })).toBe(false);
      expect(await statusOf(id)).toEqual({ status: 'fixed', since: at(95) });
      await looked(120);
      expect(await statusOf(id)).toEqual({ status: 'fixed', since: at(95) });
    });

    it('is put right by the streamer’s own bot, when it gives their link (9.8)', async () => {
      for (const [command, verified, puts] of [
        ['earn', true, false],
        ['game', false, false],
        ['game', true, true],
        ['code', true, true],
      ] as const) {
        const one = await streamer();
        const id = await streamed(one);
        await looked(90);
        await used(one, 95, command, verified);
        const what = `!${command}, ${verified ? 'verified' : 'by anybody'}`;
        expect(await missing(one, 95), what).toEqual(puts ? [] : [id]);
      }
    });

    it('is found out by the check as well, when what proves it was written late', async () => {
      const one = await streamer();
      const id = await streamed(one);
      await looked(90);
      await db.sql`
        INSERT INTO command_hits (code_id, command, minute, count, verified)
        VALUES (${one.codeId}, 'game', ${at(59)}, 1, true)
      `;
      await looked(120);
      expect(await statusOf(id)).toEqual({ status: 'fixed', since: at(120) });
      expect(await linksOf(one, 120)).toEqual({ missing: [], fixed: [id] });
    });

    it('has none while it is uncertain that it was about our game', async () => {
      const cases: [string, Parameters<typeof streamed>[1], boolean][] = [
        ['its category', { seen: [['category', 0]] }, true],
        ['a name in the title', { seen: [['name', 0]] }, false],
        [
          'the category, after its end',
          {
            seen: [
              ['name', 0],
              ['category', 61],
            ],
          },
          false,
        ],
        ['the code, and no game', { seen: [['code', 0]], game: null }, false],
        [
          'the code, and a name',
          {
            seen: [
              ['code', 0],
              ['name', 0],
            ],
          },
          true,
        ],
      ];
      for (const [what, given, certain] of cases) {
        const one = await streamer();
        const id = await streamed(one, given);
        await looked(90);
        // What is known of its link is on record all the same.
        expect((await statusOf(id))?.status, what).toBe('missing');
        expect(await missing(one, 90), what).toEqual(certain ? [id] : []);
      }
    });

    it('has one for the last stream alone, and none once a later one shows that it works', async () => {
      const one = await streamer();
      const first = await streamed(one);
      const second = await streamed(one, { from: 300, to: 360 });
      const uncertain = await streamed(one, { from: 600, to: 660, seen: [['name', 600]] });
      await looked(90);
      expect(await missing(one, 90)).toEqual([first]);
      // The one before it still has its card while nothing is known of the second.
      await looked(360);
      expect(await missing(one, 360)).toEqual([first]);
      await looked(390);
      expect(await missing(one, 390)).toEqual([second]);
      await looked(690);
      expect((await statusOf(uncertain))?.status).toBe('missing');
      expect(await missing(one, 690)).toEqual([second]);
      // One with their code in the title, and no word of which game, has no text to paste.
      const code = { from: 700, to: 730, game: null };
      await streamed(one, { ...code, seen: [['code', 700]] });
      await looked(760);
      expect(await missing(one, 760)).toEqual([second]);

      await db.sql`
        UPDATE streams SET link_status = 'ok' WHERE platform_stream_id = ${uncertain}
      `;
      expect(await missing(one, 760)).toEqual([]);
    });
  });

  describe('of a video', () => {
    const NONE: LinkLook = { found: 'none' };

    it('without one that sells for its streamer, from the first look until one finds it', async () => {
      const one = await streamer();
      const { id } = await published(one);
      expect(await linksOf(one, 0)).toEqual({ missing: [], fixed: [] });
      await read(id, NONE, 1);
      const found: MissingLink = {
        ...{ platform: 'youtube', id, title: 'NightShift, part 1', game: 'horror' },
        ...{ at: at(0), checking: false },
      };
      expect(await linksOf(one, 1)).toEqual({ missing: [found], fixed: [] });
      // It is looked at again five minutes later.
      expect((await linksOf(one, 5)).missing).toEqual([found]);
      expect((await linksOf(one, 6)).missing).toEqual([{ ...found, checking: true }]);
      await read(id, NONE, 6);
      expect((await linksOf(one, 6)).missing).toEqual([found]);
      expect(await statusOf(id)).toEqual({ status: 'missing', since: at(1) });

      await read(id, { found: 'link' }, 16);
      expect(await statusOf(id)).toEqual({ status: 'fixed', since: at(16) });
      expect(await linksOf(one, 16)).toEqual({ missing: [], fixed: [id] });
      expect((await linksOf(one, 15 + DAY)).fixed).toEqual([id]);
      expect(await linksOf(one, 16 + DAY)).toEqual({ missing: [], fixed: [] });
    });

    it('that says for sure which game it is about: in its title, or its streamer does', async () => {
      const cases: [string, Partial<VideoFacts>, boolean][] = [
        ['its title', {}, true],
        ['its description', { title: 'Scary night', description: 'NightShift' }, false],
        ['its tags', { title: 'Scary night', tags: ['NightShift'] }, false],
      ];
      for (const [what, given, certain] of cases) {
        const one = await streamer();
        const video = await published(one, given);
        await read(video.id, NONE, 1);
        expect(await missing(one, 1), what).toEqual(certain ? [video.id] : []);
        const { creatorId } = one;
        await registerVideo(sql, { creatorId, video, game: 'horror', at: at(2) });
        expect(await missing(one, 2), `${what}, registered`).toEqual([video.id]);
      }
      // Registered without a game, and nothing says which.
      const one = await streamer();
      const video = await published(one, { title: 'Scary night' });
      const { creatorId } = one;
      await registerVideo(sql, { creatorId, video, game: null, at: at(2) });
      await read(video.id, NONE, 3);
      expect((await statusOf(video.id))?.status).toBe('missing');
      expect(await missing(one, 3)).toEqual([]);
    });

    it('is never one of a Short (10.5)', async () => {
      const one = await streamer();
      const { id } = await published(one, { durationSeconds: 58 });
      await read(id, NONE, 1);
      await read(id, { found: 'short', codeInText: false }, 6);
      expect(await statusOf(id)).toEqual({ status: 'unknown', since: at(6) });
      expect(await linksOf(one, 6)).toEqual({ missing: [], fixed: [] });
    });

    it('is not put right by a visit: it says nothing of where the link stands', async () => {
      const one = await streamer();
      const { id } = await published(one);
      await read(id, NONE, 1);
      await opened(one, 2);
      expect(await missing(one, 2)).toEqual([id]);
    });
  });

  it('are listed with the newest first, as many as asked for', async () => {
    const one = await streamer();
    const old = await published(one, {}, 0);
    const stream = await streamed(one, { from: 10, to: 60 });
    // YouTube does not always say when; it counts as of when its link was missed.
    const undated = await published(one, { publishedAt: null }, 20);
    const last = await published(one, {}, 30);
    await read(undated.id, { found: 'none' }, 21);
    for (const { id } of [old, last]) await read(id, { found: 'none' }, 31);
    await looked(90);
    const order = [last.id, undated.id, stream, old.id];
    expect(await missing(one, 90)).toEqual(order);
    expect(await missing(one, 90, 3)).toEqual(order.slice(0, 3));
  });

  it('are on the dashboard for two weeks', async () => {
    const one = await streamer();
    const stream = await streamed(one);
    const video = await published(one);
    await read(video.id, { found: 'none' }, 90);
    await looked(90);
    expect(await missing(one, 89 + 14 * DAY)).toEqual([stream, video.id].sort());
    expect(await missing(one, 90 + 14 * DAY)).toEqual([]);
  });

  it('are nobody’s who is suspended or gone, and still those of who paused their emails', async () => {
    const one = await streamer();
    const id = await streamed(one);
    await looked(90);
    for (const [status, links] of [
      ['paused', [id]],
      ['suspended', []],
      ['closed', []],
      ['active', [id]],
    ] as const) {
      await db.sql`UPDATE creators SET status = ${status} WHERE id = ${one.creatorId}`;
      expect(await missing(one, 90), status).toEqual(links);
    }
  });

  it('are put right by a visit that never holds up a sign-in of the same moment', async () => {
    const one = await streamer();
    const id = await streamed(one);
    await looked(90);
    // Their invites are unlocked, so that only the stream makes the visit take the streamer.
    await db.sql`UPDATE creators SET invite_unlocked_at = ${at(1)} WHERE id = ${one.creatorId}`;
    const { creatorId } = one;
    const signIn = () =>
      issueCreatorCode(sql, { creatorId, channelName: 'any', platform: 'twitch', now: at(95) });
    const results = await atOnce<unknown>(
      db.sql,
      (tx) => tx`SELECT 1 FROM creators WHERE id = ${creatorId} FOR NO KEY UPDATE`,
      [signIn, () => opened(one, 95)],
    );
    expect(results).toEqual([expect.objectContaining({ issued: false }), true]);
    expect(await statusOf(id)).toEqual({ status: 'fixed', since: at(95) });
  });

  it('are put right with the streamer taken before their streams, as everywhere', async () => {
    const one = await streamer();
    const id = await streamed(one);
    await looked(90);
    const { creatorId } = one;
    let working: Promise<void> | undefined;
    await db.sql.begin(async (tx) => {
      await tx`SELECT 1 FROM creators WHERE id = ${creatorId} FOR NO KEY UPDATE`;
      working = sql.begin((other) => linkWorked(other, { creatorId, at: at(95) }));
      await someoneWaits(db.sql);
      await tx`SELECT 1 FROM streams WHERE platform_stream_id = ${id} FOR UPDATE NOWAIT`;
    });
    await working;
    expect(await missing(one, 95)).toEqual([]);
  });

  it('cost a streamer whose links are all right no lock', async () => {
    const one = await streamer();
    await db.sql.begin(async (tx) => {
      await tx`SELECT 1 FROM creators WHERE id = ${one.creatorId} FOR UPDATE`;
      await sql.begin((other) => linkWorked(other, { creatorId: one.creatorId, at: at(1) }));
    });
  });
});
