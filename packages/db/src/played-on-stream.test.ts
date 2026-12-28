import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { checkStreamLink } from './creator-activation';
import { creatorPageVideos } from './creator-page';
import { watchTwitchChannel } from './eventsub';
import { seedPlay, type PlayToSeed } from './fixtures';
import { playedBefore, playedOnStream } from './played-on-stream';
import {
  dueFollowups,
  streamEnded,
  streamFacts,
  streamListed,
  streamStarted,
  twitchLiveStatus,
} from './streams';
import { seedCreator, someoneWaits, useMigratedDatabase } from './test-helpers';
import { recordLinkLook } from './video-links';
import { recordVideo, registerVideo, type VideoFacts } from './videos';
import { watchYouTubeChannel } from './websub';
import { leaveAlone } from './youtube-live';

const EVENING = new Date('2026-12-24T18:00:00.000Z');
/** Minutes into the evening. */
const at = (minutes: number) => new Date(EVENING.getTime() + minutes * 60_000);
const DAY = 1440;

/** What playing a creator copy shows of a channel (plan 10.2, 10.3, P18), as the application role. */
describe('a creator copy that was played', () => {
  const db = useMigratedDatabase();
  let sql: postgres.Sql;
  let made = 0;
  let creatorId: string;
  let twitchUserId: string;

  beforeAll(async () => {
    sql = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    await db.sql`UPDATE games SET stream_names = ARRAY['NightShift'] WHERE slug = 'horror'`;
    await db.sql`UPDATE games SET stream_names = ARRAY['SZR'] WHERE slug = 'szr'`;
  });
  afterAll(() => sql.end({ timeout: 5 }));
  beforeEach(async () => {
    made += 1;
    ({ creatorId } = await seedCreator(db.sql, `plays_${made}`));
    twitchUserId = String(700_000 + made);
    await sql.begin((tx) => watchTwitchChannel(tx, { creatorId, twitchUserId, now: EVENING }));
  });

  /** Plays from this minute of the evening on. */
  const play = (from: number, minutes: number, more: Partial<PlayToSeed> = {}) =>
    seedPlay(db.sql, { creatorId, from: at(from), minutes, ...more });
  const during = (from: number, to: number) =>
    playedOnStream(sql, { creatorId, from: at(from), to: at(to) });

  describe('on a stream', () => {
    it('shows a game once it was played for ten minutes of it', async () => {
      await play(20, 9);
      expect(await during(0, 90)).toEqual([]);
      await play(40, 1);
      expect(await during(0, 90)).toEqual([{ game: 'horror', since: at(41), until: at(41) }]);
      await play(60, 5);
      expect(await during(0, 90)).toEqual([{ game: 'horror', since: at(41), until: at(65) }]);
      expect(await during(5, 5)).toEqual([]);
    });

    it('counts the minutes of the stream only, and each of them once', async () => {
      // Seven before it, five of it, and the same five on another computer.
      await play(-7, 12);
      await play(0, 5);
      expect(await during(0, 90)).toEqual([]);
      await play(3, 6);
      expect(await during(0, 90)).toEqual([]);
      // It went on past the end.
      await play(89, 30);
      expect(await during(0, 90)).toEqual([{ game: 'horror', since: at(90), until: at(90) }]);
      // A stream that begins within a minute has that minute.
      expect(await during(0.5, 89.5)).toMatchObject([{ since: at(89.5) }]);
    });

    it('puts the game that was played longest first', async () => {
      await play(0, 12);
      await play(12, 30, { game: 'cozy' });
      await play(42, 9, { game: 'szr' });
      expect((await during(0, 90)).map(({ game }) => game)).toEqual(['cozy', 'horror']);
    });

    it('is theirs, and no other copy of the game', async () => {
      await db.sql`UPDATE creators SET tier = 'full' WHERE id = ${creatorId}`;
      await db.sql`
        INSERT INTO channels (creator_id, platform, platform_channel_id, display_name, login,
                              verified_via)
        VALUES (${creatorId}, 'twitch', ${twitchUserId}, 'Plays', 'plays', 'oauth')
      `;
      await play(0, 60, { kind: 'playtest' });
      await play(0, 60, { kind: 'review' });
      const other = await seedCreator(db.sql, `plays_other_${made}`);
      await seedPlay(db.sql, { creatorId: other.creatorId, from: at(0), minutes: 60 });
      expect(await during(0, 90)).toEqual([]);
    });

    it('is known while the stream is on, for as long as they are playing', async () => {
      await play(30, 12);
      const facts = async (now: number) =>
        (await streamFacts(sql, twitchUserId, { since: at(0), now: at(now) }))?.played;
      expect(await facts(39)).toEqual([]);
      expect(await facts(40)).toEqual(['horror']);
      // They stopped at 42, and Twitch's list is read every ten minutes.
      expect(await facts(56)).toEqual(['horror']);
      expect(await facts(57)).toEqual([]);
      // Asked about a change of title, which stands for itself.
      expect((await streamFacts(sql, twitchUserId))?.played).toEqual([]);
    });
  });

  describe('makes a stream ours that nothing else spoke for', () => {
    const live = (minutes = 0) =>
      streamStarted(sql, { twitchUserId, startedAt: at(minutes), sentAt: at(minutes + 0.1) });
    const ends = async (
      minutes: number,
      streamId: string | null = `played-${made}`,
      others: { userId: string; startedAt: Date }[] = [],
    ) => {
      const known = await twitchLiveStatus(sql, twitchUserId);
      if (!known) throw new Error('the channel is not watched');
      return streamEnded(sql, { twitchUserId, streamId, at: at(minutes), known, others });
    };
    const rows = () => db.sql`
      SELECT s.id, s.platform_stream_id AS "streamId", g.slug AS game, s.title,
             s.started_at AS "startedAt", s.ended_at AS "endedAt", s.evidence,
             s.game_seen_at AS "seenAt"
      FROM streams s LEFT JOIN games g ON g.id = s.game_id WHERE s.creator_id = ${creatorId}
    `;

    it('when it ends, with what follows a stream', async () => {
      await live();
      await play(75, 12);
      expect(await ends(86)).toEqual({ live: false, ended: 1 });
      expect(await rows()).toMatchObject([
        {
          ...{ streamId: `played-${made}`, game: 'horror', title: null },
          ...{ startedAt: at(0), endedAt: at(86), seenAt: at(86) },
          evidence: { seen: [{ by: 'played', game: 'horror', at: at(85).toISOString() }] },
        },
      ]);
      const [row] = await rows();
      for (const kind of ['activation_check', 'recap'] as const) {
        expect(await dueFollowups(sql, { kind, now: at(146), limit: 500 })).toContain(row?.id);
      }
    });

    it('but not a stream on which it was played for less, or that we know nothing sure of', async () => {
      await live();
      await play(0, 9);
      expect(await ends(60)).toEqual({ live: false, ended: 0 });
      // An old message about a stream before this one.
      await live(100);
      await play(100, 30);
      expect(await ends(100.05)).toMatchObject({ ended: 0 });
      // Twitch did not say which stream it was, or another is on already.
      expect(await ends(140, null)).toMatchObject({ ended: 0 });
      await live(200);
      await play(200, 30);
      await ends(240, undefined, [{ userId: twitchUserId, startedAt: at(239) }]);
      expect(await rows()).toHaveLength(0);
    });

    it('nor when they have two channels, and it may have been on either', async () => {
      await sql.begin((tx) =>
        watchTwitchChannel(tx, { creatorId, twitchUserId: `9${twitchUserId}`, now: EVENING }),
      );
      await live();
      await play(0, 30);
      await ends(60);
      expect(await rows()).toHaveLength(0);
    });
  });

  describe('proves that our game was played (10.3)', () => {
    /** A stream whose title names SZR, which ended after an hour. */
    const named = async () => {
      const id = `named-${made}`;
      await streamListed(sql, {
        twitchUserId,
        stream: { id, startedAt: at(0) },
        seen: {
          title: 'SZR later tonight',
          match: { game: 'szr', reasons: [{ by: 'name', game: 'szr' }] },
          at: at(0),
        },
        now: at(1),
      });
      const known = await twitchLiveStatus(sql, twitchUserId);
      if (!known) throw new Error('the channel is not watched');
      await streamEnded(sql, { twitchUserId, streamId: id, at: at(60), known, others: [] });
      const [row] = await db.sql<{ id: string }[]>`
        SELECT id FROM streams WHERE platform_stream_id = ${id}
      `;
      return row?.id ?? '';
    };
    const visit = async (minutes: number) => {
      const [code] = await db.sql<{ id: string }[]>`
        INSERT INTO creator_codes (code, creator_id, is_primary)
        VALUES (${`PLAYS${made}`}, ${creatorId}, true) RETURNING id
      `;
      await sql`
        INSERT INTO visits (code_id, occurred_at, from_viewer) VALUES (${code?.id ?? ''}, ${at(minutes)}, true)
      `;
    };
    const activeSince = async () => {
      const [creator] = await db.sql<{ at: Date | null }[]>`
        SELECT activated_at AS at FROM creators WHERE id = ${creatorId}
      `;
      return creator?.at ?? null;
    };

    it('even when that is heard of late, from a game played without a connection', async () => {
      const streamId = await named();
      await visit(5);
      expect(await checkStreamLink(sql, { streamId, now: at(60) })).toEqual({
        ...{ working: true, activated: false },
      });
      // It comes online an hour after the stream. Two games of ours were played, one after the other.
      await play(10, 10, { game: 'cozy' });
      await play(20, 30);
      expect(await checkStreamLink(sql, { streamId, now: at(121) })).toEqual({
        ...{ working: true, activated: true },
      });
      expect(await activeSince()).toEqual(at(20));
      // What was played says more than what the title names, and the longest is what it was about.
      const [row] = await db.sql`
        SELECT g.slug AS game, s.evidence FROM streams s JOIN games g ON g.id = s.game_id
        WHERE s.id = ${streamId}
      `;
      expect(row).toEqual({
        game: 'horror',
        evidence: {
          seen: [
            { by: 'name', game: 'szr', at: at(0).toISOString() },
            { by: 'played', game: 'horror', at: at(30).toISOString() },
            { by: 'played', game: 'cozy', at: at(20).toISOString() },
          ],
        },
      });
    });

    it('and then its missing link is one to tell of, once', async () => {
      const streamId = await named();
      const told: string[] = [];
      const look = (minutes: number) =>
        checkStreamLink(sql, { streamId, now: at(minutes) }, async (_tx, { contentId }) => {
          told.push(contentId);
        });
      await look(60);
      // Missing by now. Whoever hears of it finds that nothing proves the match (10.4 step 6).
      await look(90);
      expect(told).toEqual([streamId]);
      await play(20, 30);
      await look(120);
      await look(150);
      expect(told).toEqual([streamId, streamId]);
    });
  });

  describe('makes a video ours that came out in the two weeks after (10.2)', () => {
    let channelId: string;
    beforeEach(async () => {
      channelId = `UC${String(made).padStart(22, 'p')}`;
      await sql.begin((tx) => watchYouTubeChannel(tx, { creatorId, channelId, now: EVENING }));
    });
    const video = (given: Partial<VideoFacts> = {}): VideoFacts => ({
      ...{ id: String((made += 1)).padStart(11, 'p'), channelId, title: 'I was not ready' },
      ...{ description: '', tags: [], publishedAt: at(0), durationSeconds: 724, isPublic: true },
      ...{ broadcast: 'none', scheduledStartAt: null, startedAt: null, endedAt: null },
      ...given,
    });
    const rowOf = async ({ id }: VideoFacts) => {
      const [row] = await db.sql<{ game: string | null; by: string[] }[]>`
        SELECT g.slug AS game,
          ARRAY(SELECT r->>'by' FROM jsonb_array_elements(v.evidence->'seen') r) AS by
        FROM videos v LEFT JOIN games g ON g.id = v.game_id WHERE v.platform_video_id = ${id}
      `;
      return row;
    };

    it('when it was played for a minute of them, and not before or after', async () => {
      const before = (days: number) => playedBefore(sql, { creatorId, at: at(days * DAY) });
      await play(0, 1);
      expect(await before(0)).toEqual([]);
      expect(await before(14)).toEqual(['horror']);
      expect(await before(14.001)).toEqual([]);
      const one = video({ publishedAt: at(3 * DAY) });
      expect(await recordVideo(sql, one, at(3 * DAY + 1))).toBe('ours');
      expect(await rowOf(one)).toEqual({ game: 'horror', by: ['played'] });
      const later = video({ publishedAt: at(15 * DAY) });
      expect(await recordVideo(sql, later, at(15 * DAY))).toBe('other');
      // Came out before it was played, and is only edited now.
      const older = video({ publishedAt: at(-1) });
      expect(await recordVideo(sql, older, at(60))).toBe('other');
    });

    it('for a stream until its end, as it was made while it was on', async () => {
      await play(5, 30);
      const stream = video({ startedAt: at(0), endedAt: at(60), publishedAt: at(0) });
      expect(await recordVideo(sql, stream, at(61))).toBe('ours');
      const on = video({ broadcast: 'live', startedAt: at(0) });
      expect(await recordVideo(sql, on, at(4))).toBe('other');
      expect(await recordVideo(sql, on, at(10))).toBe('ours');
    });

    it('and says which game it is about only while nothing better does, and only of one', async () => {
      await play(-60, 5);
      await play(-120, 90, { game: 'cozy' });
      const either = video();
      await recordVideo(sql, either, at(1));
      expect(await rowOf(either)).toEqual({ game: null, by: ['played', 'played'] });
      const tagged = video({ tags: ['szr'] });
      await recordVideo(sql, tagged, at(1));
      expect(await rowOf(tagged)).toEqual({ game: 'szr', by: ['tags', 'played', 'played'] });
      // Seen again, each reason is there once.
      await recordVideo(sql, tagged, at(2));
      expect(await rowOf(tagged)).toEqual({ game: 'szr', by: ['played', 'played', 'tags'] });
      await registerVideo(sql, { creatorId, video: either, game: 'horror', at: at(3) });
      expect(await rowOf(either)).toMatchObject({ game: 'horror' });
    });

    describe('and of one that is live, when nothing else speaks for it', () => {
      let one: VideoFacts;
      beforeEach(async () => {
        await play(-2 * DAY, 30);
        one = video({ broadcast: 'live', startedAt: at(0), title: 'Malenia, attempt 41' });
      });
      /** What a look says of it at this minute; the one after a notice is `edited`. */
      const looked = (minute: number, given: Partial<VideoFacts> = {}, edited = false) =>
        recordVideo(sql, { ...one, ...given }, at(minute), { edited });
      const links = (minute: number, found: 'link' | 'none' = 'none') =>
        recordLinkLook(sql, { videoId: one.id, look: { found }, at: at(minute) });
      /** Its first notice, and the look at its links that finds nothing. */
      const leftAlone = async () => {
        expect(await looked(1, {}, true)).toBe('ours');
        await links(2);
        expect(await rowOf(one)).toBeUndefined();
      };

      it('looks at its links once, and leaves it alone from then on, until its end', async () => {
        await leftAlone();
        for (const minute of [5, 10, 15]) {
          expect(await looked(minute)).toBe('other');
          expect(await rowOf(one)).toBeUndefined();
        }
        // Nor by an earlier look that is only written now, nor by the word of its end.
        expect(await looked(1.5)).toBe('other');
        expect(await looked(62, { broadcast: 'none', endedAt: at(60) })).toBe('other');
        expect(await rowOf(one)).toBeUndefined();
        const [left] = await db.sql<{ n: number }[]>`
          SELECT count(*)::int AS n FROM youtube_broadcasts WHERE platform_video_id = ${one.id}
        `;
        expect(left?.n).toBe(0);
      });

      it('takes it on record once its words name our game, or its streamer does', async () => {
        await leftAlone();
        expect(await looked(5, { title: 'NightShift now' })).toBe('ours');
        expect(await rowOf(one)).toEqual({ game: 'horror', by: ['title', 'played'] });
        await links(6);
        expect(await looked(10, { title: 'NightShift now' })).toBe('ours');

        one = { ...one, id: String((made += 1)).padStart(11, 'q') };
        await leftAlone();
        expect(await looked(5, { description: 'Part of a NightShift evening' })).toBe('ours');

        one = { ...one, id: String((made += 1)).padStart(11, 'q') };
        await leftAlone();
        // They need not say which game it is: they have played only this one lately.
        expect(await registerVideo(sql, { creatorId, video: one, game: null, at: at(5) })).toBe(
          true,
        );
        await links(6);
        expect(await looked(10)).toBe('ours');
        expect(await rowOf(one)).toEqual({ game: 'horror', by: ['registered', 'played'] });
      });

      it('looks at its links again after an edit, which may have put one there', async () => {
        await leftAlone();
        expect(await looked(5, {}, true)).toBe('ours');
        await links(6);
        expect(await looked(10)).toBe('other');
        // The five-minute look does not know yet, and the notice does.
        expect(await looked(15)).toBe('other');
        expect(await looked(15.5, {}, true)).toBe('ours');
        // A look at the description from before the edit says nothing of it.
        expect(await links(15.2)).toBeNull();
        await links(16, 'link');
        expect(await looked(20)).toBe('ours');
      });

      it('looks at its links again once they begin to play our game, however late we hear', async () => {
        // They are at another of ours as its links are looked at for the first time.
        await play(0, 20, { game: 'cozy' });
        await leftAlone();
        expect(await looked(5)).toBe('other');
        // Played from minute 7 on, which the game could only tell after a while.
        expect(await looked(10)).toBe('other');
        await play(7, 7);
        expect(await looked(15)).toBe('ours');
        expect(await rowOf(one)).toEqual({ game: 'horror', by: ['played'] });
        await links(17);
        // They go on after a break: the look at its links was after they had begun.
        await play(20, 60);
        for (const minute of [25, 40, 80]) expect(await looked(minute)).toBe('other');
        expect(await rowOf(one)).toBeUndefined();
      });

      it('leaves it alone also when a look comes as the one at its links is being written', async () => {
        expect(await looked(1, {}, true)).toBe('ours');
        let look: Promise<unknown> | undefined;
        await sql.begin(async (tx) => {
          await tx`DELETE FROM videos WHERE platform_video_id = ${one.id}`;
          look = looked(5);
          await someoneWaits(db.sql);
          await leaveAlone(tx, { videoId: one.id, at: at(2) });
        });
        expect(await look).toBe('other');
        expect(await rowOf(one)).toBeUndefined();
      });

      it('does not miss that they begin in the minute of the look at its links', async () => {
        expect(await looked(1, {}, true)).toBe('ours');
        await links(2.5);
        await play(2, 1);
        expect(await looked(5)).toBe('ours');
      });
    });

    it('and stays only with a link or a code of theirs, for it may be about any game', async () => {
      await play(-60, 5);
      const look = (one: VideoFacts, found: 'link' | 'none' | 'silence', minutes: number) =>
        recordLinkLook(sql, { videoId: one.id, look: { found }, at: at(minutes) });
      const [linked, bare, silent, short, shortWithCode, named] = [
        ...[video(), video(), video(), video(), video()],
        video({ title: 'NightShift, night one' }),
      ];
      for (const one of [linked, bare, silent, short, shortWithCode, named]) {
        if (one) await recordVideo(sql, one, at(1));
      }
      if (!linked || !bare || !silent || !short || !shortWithCode || !named) throw new Error();
      // Until then nobody else sees it.
      const shown = async () => (await creatorPageVideos(sql, creatorId)).map(({ id }) => id);
      expect(await shown()).toEqual([named.id]);

      await look(linked, 'link', 2);
      await look(bare, 'none', 2);
      await look(named, 'none', 2);
      for (const [one, codeInText] of [
        [short, false],
        [shortWithCode, true],
      ] as const) {
        const found = { found: 'short', codeInText } as const;
        await recordLinkLook(sql, { videoId: one.id, look: found, at: at(2) });
      }
      expect(await rowOf(bare)).toBeUndefined();
      expect(await rowOf(short)).toBeUndefined();
      for (const one of [linked, shortWithCode, named]) expect(await rowOf(one)).toBeDefined();
      expect((await shown()).sort()).toEqual([linked.id, shortWithCode.id, named.id].sort());
      // Its links gave no answer: looked at again, a few times.
      for (const minutes of [2, 10, 30]) {
        await look(silent, 'silence', minutes);
        expect(await rowOf(silent)).toBeDefined();
      }
      await look(silent, 'silence', 60);
      expect(await rowOf(silent)).toBeUndefined();

      // The link made them active, and an edit that adds one brings a video back.
      const [creator] = await db.sql<{ at: Date | null }[]>`
        SELECT activated_at AS at FROM creators WHERE id = ${creatorId}
      `;
      expect(creator?.at).toEqual(at(2));
      expect(await recordVideo(sql, bare, at(90), { edited: true })).toBe('ours');
    });
  });
});
