import { matchStream, type StreamMatch, type StreamSignal } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { forgetTwitchChannel, watchTwitchChannel } from './eventsub';
import { seedPlay } from './fixtures';
import {
  dueFollowups,
  putOffFollowup,
  streamEnded,
  streamFacts,
  streamListed,
  streamStarted,
  takeFollowup,
  twitchLiveStatus,
  type SeenStream,
  type StreamFollowup,
} from './streams';
import { asApp, seedCreator, someoneWaits, useMigratedDatabase } from './test-helpers';

const EVENING = new Date('2026-12-24T18:00:00.000Z');
/** Minutes into the evening. */
const at = (minutes: number) => new Date(EVENING.getTime() + minutes * 60_000);

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length < 2) return [[...items]];
  return items.flatMap((item, i) =>
    permutations(items.filter((_, j) => j !== i)).map((rest) => [item, ...rest]),
  );
}

/** Live status and our games' streams (plan 10.1, 10.6), written as the application role. */
describe('streams on Twitch', () => {
  const db = useMigratedDatabase();
  let sql: postgres.Sql;
  let n = 0;

  beforeAll(() => {
    sql = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(() => sql.end({ timeout: 5 }));

  /** A streamer, with a channel of theirs that we watch. */
  const streamer = async () => {
    n += 1;
    const { creatorId } = await seedCreator(db.sql, `streams_${n}`);
    const twitchUserId = await channelOf(creatorId);
    return { creatorId, twitchUserId };
  };
  const channelOf = async (creatorId: string) => {
    n += 1;
    const twitchUserId = String(300_000 + n);
    await sql.begin((tx) => watchTwitchChannel(tx, { creatorId, twitchUserId, now: EVENING }));
    return twitchUserId;
  };
  const statusOf = async (creatorId: string) => {
    const [row] = await db.sql<{ is_live: boolean; since: Date }[]>`
      SELECT is_live, since FROM live_status WHERE creator_id = ${creatorId}
    `;
    return row && { live: row.is_live, since: row.since };
  };
  const streamsOf = (creatorId: string) => db.sql<
    {
      platform_stream_id: string;
      game: string | null;
      title: string;
      started_at: Date;
      ended_at: Date | null;
      evidence: object;
    }[]
  >`
    SELECT s.platform_stream_id, g.slug AS game, s.title, s.started_at, s.ended_at, s.evidence
    FROM streams s LEFT JOIN games g ON g.id = s.game_id
    WHERE s.creator_id = ${creatorId} ORDER BY s.started_at
  `;
  const followupsOf = async (creatorId: string) => {
    const rows = await db.sql<{ kind: string; due_at: Date; done_at: Date | null }[]>`
      SELECT f.kind, f.due_at, f.done_at FROM stream_followups f
      JOIN streams s ON s.id = f.stream_id
      WHERE s.creator_id = ${creatorId} ORDER BY s.started_at, f.kind
    `;
    return rows.map(({ kind, due_at: due, done_at: done }) => ({ kind, due, done }));
  };

  const match = (game: string | null, ...by: StreamSignal[]): StreamMatch => ({
    game,
    reasons: by.map((one) => ({ by: one, game: one === 'code' ? null : game })),
  });
  const seen = (minutes: number, title: string, matched: StreamMatch): SeenStream => ({
    title,
    match: matched,
    at: at(minutes),
  });
  const started = async (twitchUserId: string, minutes: number, sent = minutes + 0.1) => {
    const start = { twitchUserId, startedAt: at(minutes), sentAt: at(sent) };
    const status = await streamStarted(sql, start);
    return status && (status.isLive ? 'live' : 'over');
  };
  const ended = async (
    twitchUserId: string,
    minutes: number,
    streamId: string | null = null,
    others: { userId: string; startedAt: Date }[] = [],
  ) => {
    const known = (await twitchLiveStatus(sql, twitchUserId)) ?? {
      ...{ isLive: false, since: at(0), asOf: at(0) },
    };
    return streamEnded(sql, { twitchUserId, streamId, at: at(minutes), known, others });
  };
  /** The stream `id` that began at `start`, listed at `now`. */
  const listed = (
    twitchUserId: string,
    [id, start]: [string, number],
    now: number,
    what: SeenStream | null = null,
  ) =>
    streamListed(sql, {
      twitchUserId,
      stream: { id, startedAt: at(start) },
      seen: what,
      now: at(now),
    });

  describe('whether a streamer is live', () => {
    it('is what was true last, in whatever order the messages are handled', async () => {
      // A stream, a restart whose start comes before the word of the end, and the end of that.
      const messages = [
        (id: string) => started(id, 0),
        (id: string) => ended(id, 60, 'one'),
        (id: string) => started(id, 59.8, 60.2),
      ];
      for (const order of permutations(messages)) {
        const { creatorId, twitchUserId } = await streamer();
        for (const message of order) await message(twitchUserId);
        expect(await statusOf(creatorId)).toEqual({ live: true, since: at(59.8) });
        // Said again, it changes nothing.
        for (const message of order) await message(twitchUserId);
        expect(await statusOf(creatorId)).toEqual({ live: true, since: at(59.8) });
      }
      const all = [...messages, (id: string) => ended(id, 120, 'two')];
      for (const order of permutations(all)) {
        const { creatorId, twitchUserId } = await streamer();
        for (const message of order) await message(twitchUserId);
        expect(await statusOf(creatorId)).toEqual({ live: false, since: at(120) });
      }
    });

    it('says so to who asks, and nothing of a channel we do not watch', async () => {
      const { twitchUserId } = await streamer();
      const before = await twitchLiveStatus(sql, twitchUserId);
      expect(before).toMatchObject({ isLive: false, twitchUserIds: [twitchUserId] });
      expect(await started(twitchUserId, 0)).toBe('live');
      expect(await twitchLiveStatus(sql, twitchUserId)).toEqual({
        isLive: true,
        since: at(0),
        asOf: at(0.1),
        twitchUserIds: [twitchUserId],
      });
      expect(await twitchLiveStatus(sql, '299999')).toBeNull();
    });

    it('does not take an old message that is sent again for news', async () => {
      const { creatorId, twitchUserId } = await streamer();
      await started(twitchUserId, 0);
      await ended(twitchUserId, 60);
      expect(await started(twitchUserId, 0, 61)).toBe('over');
      expect(await statusOf(creatorId)).toEqual({ live: false, since: at(60) });
      // One that Twitch was slow to send at all, though, is of a stream that began since.
      expect(await started(twitchUserId, 70, 85)).toBe('live');
      expect(await statusOf(creatorId)).toEqual({ live: true, since: at(70) });
    });

    it('believes Twitch’s list, but not for a while after an end', async () => {
      const { creatorId, twitchUserId } = await streamer();
      // Nobody told us that it began.
      expect(await listed(twitchUserId, ['one', 0], 8)).toBe('live');
      expect(await statusOf(creatorId)).toEqual({ live: true, since: at(0) });
      await ended(twitchUserId, 60, 'one');
      expect(await listed(twitchUserId, ['one', 0], 61)).toBe('over');
      expect(await listed(twitchUserId, ['two', 59.8], 64.9)).toBe('over');
      expect(await statusOf(creatorId)).toEqual({ live: false, since: at(60) });
      // A stream that began since is another one, and one still listed later never ended.
      expect(await listed(twitchUserId, ['two', 60.5], 61)).toBe('live');
      expect(await statusOf(creatorId)).toEqual({ live: true, since: at(60.5) });
      expect(await listed(twitchUserId, ['one', 0], 61.5)).toBe('over');
      await ended(twitchUserId, 70, 'two');
      expect(await listed(twitchUserId, ['two', 60.5], 75)).toBe('live');
      expect(await statusOf(creatorId)).toEqual({ live: true, since: at(60.5) });
      // Word of the first end again is older than all this, and that of a later one is not.
      await ended(twitchUserId, 60, 'one');
      expect((await statusOf(creatorId))?.live).toBe(true);
      await ended(twitchUserId, 76, 'two');
      expect(await statusOf(creatorId)).toEqual({ live: false, since: at(76) });
    });

    it('stays true while another stream of theirs is on', async () => {
      const { creatorId, twitchUserId } = await streamer();
      const second = await channelOf(creatorId);
      await started(twitchUserId, 0);
      await started(second, 30);
      expect((await twitchLiveStatus(sql, second))?.twitchUserIds).toEqual([twitchUserId, second]);
      const first = { userId: twitchUserId, startedAt: at(0) };
      expect(await ended(second, 60, 'b1', [first])).toEqual({ live: true, ended: 0 });
      expect(await statusOf(creatorId)).toEqual({ live: true, since: at(0) });
      expect(await ended(twitchUserId, 90, 'a1')).toEqual({ live: false, ended: 0 });
      expect(await statusOf(creatorId)).toEqual({ live: false, since: at(90) });
    });

    it('does not end by what was known before a start that was handled meanwhile', async () => {
      const { creatorId, twitchUserId } = await streamer();
      await started(twitchUserId, 0);
      const known = await twitchLiveStatus(sql, twitchUserId);
      if (!known) throw new Error('we watch this channel');
      await listed(twitchUserId, ['two', 60.2], 60.5, seen(60.2, 'x', match('szr', 'name')));
      const end = { twitchUserId, streamId: 'one', at: at(60.3), known, others: [] };
      expect(await streamEnded(sql, end)).toBe('changed');
      expect(await statusOf(creatorId)).toEqual({ live: true, since: at(60.2) });
      expect((await streamsOf(creatorId))[0]?.ended_at).toBeNull();
    });

    it('is not kept for a channel we do not watch, or no longer', async () => {
      const { creatorId, twitchUserId } = await streamer();
      const none = seen(0, 'Night one', match('horror', 'category'));
      await sql.begin((tx) => forgetTwitchChannel(tx, { twitchUserId, now: at(0) }));
      for (const id of [twitchUserId, '299999']) {
        expect(await streamFacts(sql, id)).toBeNull();
        expect(await started(id, 0)).toBeNull();
        expect(await listed(id, ['one', 0], 1, none)).toBeNull();
        expect(await ended(id, 60)).toBeNull();
      }
      expect(await statusOf(creatorId)).toBeUndefined();
      expect(await streamsOf(creatorId)).toHaveLength(0);

      const closed = await streamer();
      await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${closed.creatorId}`;
      expect(await started(closed.twitchUserId, 0)).toBeNull();
      expect(await streamFacts(sql, closed.twitchUserId)).toBeNull();
    });

    it('never locks up when a streamer leaves with both channels as a message comes in', async () => {
      const { creatorId, twitchUserId } = await streamer();
      const second = await channelOf(creatorId);
      let message: Promise<unknown> | undefined;
      await sql.begin(async (tx) => {
        // The one that is locked last by whoever handles a message.
        await forgetTwitchChannel(tx, { twitchUserId: second, now: at(0) });
        message = streamStarted(sql, { twitchUserId, startedAt: at(0), sentAt: at(0) });
        await db.sql`SELECT pg_sleep(0.1)`;
        await forgetTwitchChannel(tx, { twitchUserId, now: at(0) });
      });
      expect(await message).toBeNull();
    });

    it('never locks up when a streamer signs in as they go live', async () => {
      const { creatorId, twitchUserId } = await streamer();
      let message: Promise<unknown> | undefined;
      await sql.begin(async (tx) => {
        // As `signInCreator` does: first the streamer, and later the channel they signed in with.
        await tx`SELECT 1 FROM creators WHERE id = ${creatorId} FOR UPDATE`;
        message = started(twitchUserId, 0);
        await someoneWaits(db.sql);
        await watchTwitchChannel(tx, { creatorId, twitchUserId, now: at(0) });
      });
      expect(await message).toBe('live');
    });

    it('is not written once a channel is being forgotten', async () => {
      const { creatorId, twitchUserId } = await streamer();
      let writing: Promise<unknown> | undefined;
      await sql.begin(async (tx) => {
        await forgetTwitchChannel(tx, { twitchUserId, now: at(1) });
        writing = listed(twitchUserId, ['one', 0], 1, seen(0, 'x', match('horror', 'category')));
        // Long enough for it to get as far as it can: it waits for this transaction.
        await new Promise((resolve) => setTimeout(resolve, 150));
      });
      expect(await writing).toBeNull();
      expect(await statusOf(creatorId)).toBeUndefined();
      expect(await streamsOf(creatorId)).toHaveLength(0);
    });
  });

  describe('a stream of our games', () => {
    it('is compared with its streamer’s codes and our games', async () => {
      const { creatorId, twitchUserId } = await streamer();
      await db.sql`
        INSERT INTO creator_codes (code, creator_id, is_primary)
        VALUES ('STREAMS_B', ${creatorId}, true), ('STREAMS_A', ${creatorId}, false)
      `;
      await asApp(db.sql, async (tx) => {
        await tx`
          UPDATE games SET twitch_category_id = '900001', stream_names = ARRAY['Night Shift']
          WHERE slug = 'horror'
        `;
        const facts = await streamFacts(tx, twitchUserId);
        expect(facts?.codes).toEqual(['STREAMS_A', 'STREAMS_B']);
        expect(facts?.games).toEqual([
          { slug: 'cozy', twitchCategoryId: null, streamNames: [] },
          { slug: 'horror', twitchCategoryId: '900001', streamNames: ['Night Shift'] },
          { slug: 'szr', twitchCategoryId: null, streamNames: [] },
        ]);
      });
    });

    it('is stored once, with why it is ours and what it is about by now', async () => {
      const { creatorId, twitchUserId } = await streamer();
      const night = seen(0, 'Night one', match('horror', 'category'));
      // Two messages about it at once.
      await Promise.all([
        listed(twitchUserId, ['four', 0], 1, night),
        listed(twitchUserId, ['four', 0], 1, night),
      ]);
      expect([...(await streamsOf(creatorId))]).toEqual([
        {
          platform_stream_id: 'four',
          game: 'horror',
          title: 'Night one',
          started_at: at(0),
          ended_at: null,
          evidence: { seen: [{ by: 'category', game: 'horror', at: at(0).toISOString() }] },
        },
      ]);
      // They switch to another of ours. Word of a switch before that comes late.
      await listed(twitchUserId, ['four', 0], 41, seen(40, 'Cozy now', match('cozy', 'category')));
      await listed(twitchUserId, ['four', 0], 42, seen(20, 'SZR!', match('szr', 'name')));
      // Then to a stream that has only their code in its title, and back to the first game.
      await listed(twitchUserId, ['four', 0], 51, seen(50, 'code X', match(null, 'code')));
      const [row] = await streamsOf(creatorId);
      expect(row).toMatchObject({ game: 'cozy', title: 'code X', ended_at: null });
      expect(row?.evidence).toEqual({
        seen: [
          { by: 'category', game: 'horror', at: at(0).toISOString() },
          { by: 'category', game: 'cozy', at: at(40).toISOString() },
          { by: 'name', game: 'szr', at: at(20).toISOString() },
          { by: 'code', game: null, at: at(50).toISOString() },
        ],
      });
      // The same reason earlier than we knew.
      await listed(twitchUserId, ['four', 0], 60, seen(30, '-', match('cozy', 'category')));
      const [again] = await streamsOf(creatorId);
      expect(again).toMatchObject({ game: 'cozy', title: 'code X' });
      expect(JSON.stringify(again?.evidence)).toContain(at(30).toISOString());
      expect(JSON.stringify(again?.evidence)).not.toContain(at(40).toISOString());
    });

    it('keeps a title that PostgreSQL would refuse as it came', async () => {
      const { creatorId, twitchUserId } = await streamer();
      const odd = seen(0, 'Night\u0000 one \ud83d', match('horror', 'category'));
      await listed(twitchUserId, ['five', 0], 1, odd);
      expect((await streamsOf(creatorId))[0]?.title).toBe('Night\ufffd one \ufffd');
    });

    it('ends when Twitch says so, and only then', async () => {
      const { creatorId, twitchUserId } = await streamer();
      await listed(twitchUserId, ['six', 0], 1, seen(0, 'Night one', match('horror', 'category')));
      // They move on to a game that is not ours, which is nobody's business here.
      expect(await listed(twitchUserId, ['six', 0], 50)).toBe('live');
      expect((await streamsOf(creatorId))[0]?.ended_at).toBeNull();
      expect(await followupsOf(creatorId)).toEqual([]);
      expect(await ended(twitchUserId, 90, 'six')).toEqual({ live: false, ended: 1 });
      expect((await streamsOf(creatorId))[0]).toMatchObject({ ended_at: at(90), game: 'horror' });
      const due = [
        { kind: 'activation_check', due: at(90), done: null },
        { kind: 'recap', due: at(150), done: null },
      ];
      expect(await followupsOf(creatorId)).toEqual(due);
      // Twice changes nothing.
      expect(await ended(twitchUserId, 90, 'six')).toEqual({ live: false, ended: 0 });
      expect(await followupsOf(creatorId)).toEqual(due);
    });

    it('ends the one that is meant around a restart, in either order', async () => {
      const night = (minutes: number) => seen(minutes, 'Night', match('horror', 'category'));
      for (const streamId of ['seven', null]) {
        for (const endFirst of [true, false]) {
          const { creatorId, twitchUserId } = await streamer();
          const [one, two] = [`one-${n}`, `two-${n}`];
          await listed(twitchUserId, [one, 0], 1, night(0));
          const end = () => ended(twitchUserId, 60, streamId && one);
          if (endFirst) await end();
          await started(twitchUserId, 59.8, 60.2);
          if (!endFirst) await end();
          await listed(twitchUserId, [two, 59.8], 61, night(59.8));
          const both = await streamsOf(creatorId);
          expect(both.map((row) => row.ended_at)).toEqual([at(60), null]);
          expect(await followupsOf(creatorId)).toHaveLength(2);
          expect(await statusOf(creatorId)).toEqual({ live: true, since: at(59.8) });
        }
      }
    });

    it('ends when a newer one is on the channel, if nobody said so', async () => {
      const { creatorId, twitchUserId } = await streamer();
      const night = seen(0, 'Night one', match('horror', 'category'));
      await listed(twitchUserId, ['eight', 0], 1, night);
      // The next stream is of another game: all we hear is that it is on.
      await listed(twitchUserId, ['nine', 300], 301);
      const rows = await streamsOf(creatorId);
      expect(rows.map((row) => [row.platform_stream_id, row.ended_at])).toEqual([
        ['eight', at(300)],
      ]);
      expect(await followupsOf(creatorId)).toHaveLength(2);
    });

    it('takes the earliest end it hears of, and moves what follows with it', async () => {
      const { creatorId, twitchUserId } = await streamer();
      const night = seen(0, 'Night one', match('horror', 'category'));
      await listed(twitchUserId, ['ten', 0], 1, night);
      // First only that a newer one is on, then the message about the end itself, then another.
      await listed(twitchUserId, ['eleven', 100], 101);
      expect(await ended(twitchUserId, 95, 'ten')).toEqual({ live: true, ended: 0 });
      await ended(twitchUserId, 97, 'ten');
      expect((await streamsOf(creatorId))[0]?.ended_at).toEqual(at(95));
      expect((await followupsOf(creatorId)).map((one) => one.due)).toEqual([at(95), at(155)]);
    });

    it('drops one that only a title set after its end made ours', async () => {
      const { creatorId, twitchUserId } = await streamer();
      // Set for the next stream, and taken for this one before word of its end had come.
      const next = seen(60.5, 'Horror tonight', match('horror', 'category'));
      await started(twitchUserId, 0);
      await listed(twitchUserId, ['twelve', 0], 61.5, next);
      expect(await streamsOf(creatorId)).toHaveLength(1);
      expect(await ended(twitchUserId, 60, 'twelve')).toEqual({ live: false, ended: 1 });
      expect(await streamsOf(creatorId)).toHaveLength(0);
      // One with a reason of its own stays, and so does one with evidence of another kind.
      const night = seen(70, 'Night one', match('horror', 'category'));
      await listed(twitchUserId, ['thirteen', 70], 71, night);
      await listed(twitchUserId, ['thirteen', 70], 131, seen(131, 'SZR', match('szr', 'name')));
      await ended(twitchUserId, 130, 'thirteen');
      await listed(twitchUserId, ['fourteen', 140], 141, seen(171, 'SZR', match('szr', 'name')));
      await db.sql`
        UPDATE streams SET evidence = evidence || '{"session": "x"}'
        WHERE platform_stream_id = 'fourteen'
      `;
      await ended(twitchUserId, 170, 'fourteen');
      expect((await streamsOf(creatorId)).map((row) => row.platform_stream_id)).toEqual([
        'thirteen',
        'fourteen',
      ]);
    });

    it('leaves the streams of the streamer’s other channel alone while that one is on', async () => {
      const { creatorId, twitchUserId } = await streamer();
      const second = await channelOf(creatorId);
      const night = seen(0, 'Night one', match('horror', 'category'));
      await listed(twitchUserId, ['a1', 0], 1, night);
      await listed(second, ['b1', 10], 11, night);
      const first = { userId: twitchUserId, startedAt: at(0) };
      expect(await ended(second, 60, 'b1', [first])).toEqual({ live: true, ended: 1 });
      expect((await streamsOf(creatorId)).map((row) => row.ended_at)).toEqual([null, at(60)]);
      // Neither is on any more, and nobody had told us of the first one's end.
      await listed(second, ['b2', 70], 71, night);
      expect(await ended(second, 90, 'b2')).toEqual({ live: false, ended: 2 });
      const ends = (await streamsOf(creatorId)).map((row) => row.ended_at);
      expect(ends).toEqual([at(90), at(60), at(90)]);
      // Leaving with one channel takes that one's streams, and keeps the other's.
      await sql.begin((tx) => forgetTwitchChannel(tx, { twitchUserId: second, now: at(61) }));
      const left = await streamsOf(creatorId);
      expect(left.map((row) => row.platform_stream_id)).toEqual(['a1']);
    });
  });

  describe('the game that a stream counts for (`stream-game.ts`)', () => {
    const [HORROR, CHATTING] = ['900001', '509658'];
    let who: { creatorId: string; twitchUserId: string };
    let code: string;

    beforeEach(async () => {
      // Horror has its category on Twitch by now. The other two go by their names.
      await db.sql`
        UPDATE games SET twitch_category_id = CASE WHEN slug = 'horror' THEN ${HORROR} END,
          stream_names = ARRAY[CASE slug
            WHEN 'horror' THEN 'Night Shift' WHEN 'cozy' THEN 'Moss Garden' ELSE 'SZR' END]
      `;
      who = await streamer();
      code = `STREAMS_${n}`;
      await db.sql`
        INSERT INTO creator_codes (code, creator_id, is_primary) VALUES (${code}, ${who.creatorId}, true)
      `;
    });
    afterAll(() => db.sql`UPDATE games SET twitch_category_id = NULL, stream_names = '{}'`);

    /** What Twitch says of the one stream they have, at this minute of it, as the worker takes it. */
    const look = async (minute: number, title: string, categoryId = CHATTING) => {
      const facts = await streamFacts(sql, who.twitchUserId, { since: at(0), now: at(minute) });
      const matched = facts && matchStream({ title, categoryId }, facts);
      await listed(
        who.twitchUserId,
        [`counts-${who.twitchUserId}`, 0],
        minute,
        matched && seen(minute, title, matched),
      );
    };
    /** The game, and the minute of the last sign that it is played. */
    const counts = async () => {
      const [row] = await db.sql<{ game: string | null; seen: Date | null }[]>`
        SELECT g.slug AS game, s.game_seen_at AS seen
        FROM streams s LEFT JOIN games g ON g.id = s.game_id WHERE s.creator_id = ${who.creatorId}
      `;
      return row && [row.game, row.seen && (+row.seen - +EVENING) / 60_000];
    };

    it('is no longer on once its category is left, whatever the title still says', async () => {
      const title = `Night Shift with chat | code ${code}`;
      await look(1, title, HORROR);
      await look(11, title);
      await look(21, `Chatting | code ${code}`);
      expect(await counts()).toEqual(['horror', 1]);
      await look(31, title, HORROR);
      expect(await counts()).toEqual(['horror', 31]);
      // A game without a category has nothing but its title to go by.
      await db.sql`UPDATE games SET twitch_category_id = NULL WHERE slug = 'horror'`;
      await look(41, title);
      expect(await counts()).toEqual(['horror', 41]);
    });

    it('stays the one it was seen under, though the title has named another all along', async () => {
      const title = 'Horror tonight, Moss Garden tomorrow';
      for (const minute of [1, 11, 21]) await look(minute, title, HORROR);
      for (const minute of [31, 41]) await look(minute, title);
      expect(await counts()).toEqual(['horror', 21]);
      // So it is in whatever order the looks are written down.
      for (const order of permutations([
        () => look(1, title, HORROR),
        () => look(11, title, HORROR),
        () => look(21, title),
      ])) {
        await db.sql`DELETE FROM streams`;
        for (const one of order) await one();
        expect(await counts()).toEqual(['horror', 11]);
      }
    });

    it('goes on to another that has no category once the title begins to name it', async () => {
      await look(1, 'Night one', HORROR);
      await look(41, 'SZR next');
      expect(await counts()).toEqual(['szr', 41]);
      // Twitch’s list was behind, and still has what was on before.
      await look(40, 'Night one', HORROR);
      expect(await counts()).toEqual(['szr', 41]);
      // The name of one that has a category does not say that it is on.
      await look(51, 'Night Shift again in a bit');
      expect(await counts()).toEqual(['szr', 41]);
      await look(61, 'Night Shift again', HORROR);
      expect(await counts()).toEqual(['horror', 61]);
      // One title after the other, whatever was named before.
      await look(71, 'Moss Garden, first look');
      await look(81, 'SZR once more');
      expect(await counts()).toEqual(['szr', 81]);
      await look(91, 'Moss Garden after all');
      await look(86, 'SZR once more');
      expect(await counts()).toEqual(['cozy', 91]);
    });

    it('is on for as long as their own copy is played, in any category', async () => {
      await seedPlay(db.sql, { creatorId: who.creatorId, from: at(0), minutes: 90 });
      for (const [minute, title, game, last] of [
        [11, 'chill', 'horror', 11],
        [51, 'chill', 'horror', 51],
        // They stopped after an hour and a half, which the next looks still know.
        [91, 'chill', 'horror', 90],
        [101, 'SZR, first look', 'horror', 90],
        [111, 'SZR, first look', 'szr', 111],
      ] as const) {
        await look(minute, title);
        expect(await counts(), `minute ${minute}`).toEqual([game, last]);
      }
    });

    it('is only a guess while the title names one whose category it is not in', async () => {
      await look(1, `Night Shift tonight | code ${code}`);
      expect(await counts()).toEqual(['horror', null]);
      await db.sql`UPDATE games SET twitch_category_id = '900002' WHERE slug = 'cozy'`;
      await look(21, `Moss Garden tonight | code ${code}`);
      await look(11, `Night Shift later | code ${code}`);
      expect(await counts()).toEqual(['cozy', null]);
      // Any sign is better.
      await look(31, 'SZR first');
      expect(await counts()).toEqual(['szr', 31]);
    });

    it('is not kept on by the streamer’s code, which stands for all of them', async () => {
      await look(1, `SZR tonight | code ${code}`);
      await look(11, `Something else | code ${code}`);
      expect(await counts()).toEqual(['szr', 1]);
    });

    it('is told by a late word of its category, unless the title began to name another since', async () => {
      await look(11, 'SZR tonight');
      await look(31, 'SZR tonight');
      await look(5, 'Night one', HORROR);
      expect(await counts()).toEqual(['szr', 31]);
      await look(21, 'SZR tonight', HORROR);
      expect(await counts()).toEqual(['horror', 21]);
      await look(41, 'SZR tonight');
      expect(await counts()).toEqual(['horror', 21]);
    });

    it('has nothing to do with the title of the stream, which is always the last one', async () => {
      await look(1, `Night one | code ${code}`, HORROR);
      await look(31, `Good night | code ${code}`);
      await look(21, `One more | code ${code}`);
      expect((await streamsOf(who.creatorId))[0]).toMatchObject({
        ...{ game: 'horror', title: `Good night | code ${code}` },
      });
    });
  });

  describe('what follows a stream', () => {
    const due = (kind: StreamFollowup, minutes: number, limit = 10) =>
      dueFollowups(sql, { kind, now: at(minutes), limit });
    const take = (streamId: string, kind: StreamFollowup, minutes: number) =>
      sql.begin((tx) => takeFollowup(tx, { streamId, kind, now: at(minutes) }));
    const night = seen(0, 'Night one', match('horror', 'category'));
    const over = async (id: string, minutes: number) => {
      const { creatorId, twitchUserId } = await streamer();
      await listed(twitchUserId, [id, 0], 1, night);
      await ended(twitchUserId, minutes, id);
      const [row] = await db.sql<{ id: string }[]>`
        SELECT id FROM streams WHERE platform_stream_id = ${id}
      `;
      return { creatorId, twitchUserId, streamId: row?.id ?? '' };
    };

    beforeEach(async () => {
      await db.sql`DELETE FROM streams`;
    });

    it('is due at its time, the longest due first, and is taken once', async () => {
      const [later, first] = [await over('f2', 95), await over('f1', 90)];
      expect(await due('activation_check', 89)).toEqual([]);
      expect(await due('activation_check', 96)).toEqual([first.streamId, later.streamId]);
      expect(await due('activation_check', 96, 1)).toEqual([first.streamId]);
      expect(await take(first.streamId, 'activation_check', 89)).toBeNull();
      expect(await take(first.streamId, 'activation_check', 96)).toEqual({
        ...{ creatorId: first.creatorId, startedAt: at(0), endedAt: at(90) },
      });
      expect(await take(first.streamId, 'activation_check', 96)).toBeNull();
      expect(await due('activation_check', 96)).toEqual([later.streamId]);
      // The recap has its own time.
      expect(await due('recap', 149)).toEqual([]);
      expect(await due('recap', 155)).toEqual([first.streamId, later.streamId]);
      expect(await take(first.streamId, 'recap', 150)).toMatchObject({ endedAt: at(90) });
    });

    it('is still due when the job that took it failed, and never goes to two at once', async () => {
      const { streamId, creatorId } = await over('f3', 90);
      const failing = sql.begin(async (tx) => {
        expect(await takeFollowup(tx, { streamId, kind: 'recap', now: at(200) })).not.toBeNull();
        // Another run meanwhile passes it over rather than waiting for it.
        expect(await take(streamId, 'recap', 200)).toBeNull();
        throw new Error('the job failed');
      });
      await expect(failing).rejects.toThrow('the job failed');
      expect(await due('recap', 200)).toEqual([streamId]);
      // Nor does it wait for its streamer, who is signing in just now.
      await sql.begin(async (tx) => {
        await tx`SELECT 1 FROM creators WHERE id = ${creatorId} FOR UPDATE`;
        expect(await take(streamId, 'recap', 200)).toBeNull();
      });
      expect(await take(streamId, 'recap', 200)).not.toBeNull();
    });

    it('can be put off by who took it, without the others', async () => {
      const { streamId, creatorId } = await over('f6', 90);
      const other = await over('f7', 90);
      await sql.begin(async (tx) => {
        await takeFollowup(tx, { streamId, kind: 'activation_check', now: at(90) });
        await putOffFollowup(tx, { streamId, kind: 'activation_check', dueAt: at(120) });
      });
      expect(await due('activation_check', 119)).toEqual([other.streamId]);
      expect(await due('activation_check', 120)).toEqual([other.streamId, streamId]);
      expect(await followupsOf(creatorId)).toEqual([
        { kind: 'activation_check', due: at(120), done: null },
        { kind: 'recap', due: at(150), done: null },
      ]);
    });

    it('waits for the real end of a stream that turned out to be live', async () => {
      const { twitchUserId, creatorId, streamId } = await over('f4', 90);
      await take(streamId, 'activation_check', 91);
      expect(await listed(twitchUserId, ['f4', 0], 100)).toBe('live');
      expect((await streamsOf(creatorId))[0]?.ended_at).toBeNull();
      expect(await due('recap', 200)).toEqual([]);
      expect(await take(streamId, 'recap', 200)).toBeNull();
      await ended(twitchUserId, 180, 'f4');
      // The recap moves with the end. The check has been done, and one is enough.
      expect(await followupsOf(creatorId)).toEqual([
        { kind: 'activation_check', due: at(90), done: at(91) },
        { kind: 'recap', due: at(240), done: null },
      ]);
    });

    it('is nothing to do for a streamer who has closed their account', async () => {
      const { creatorId, streamId } = await over('f8', 90);
      await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${creatorId}`;
      expect(await due('recap', 200)).toEqual([]);
      expect(await take(streamId, 'recap', 200)).toBeNull();
    });

    it('goes with its stream, and the application cannot drop it', async () => {
      const { twitchUserId, creatorId } = await over('f5', 90);
      await expect(
        asApp(db.sql, (tx) => tx`DELETE FROM stream_followups WHERE kind = 'recap'`),
      ).rejects.toThrow(/permission denied/);
      await expect(
        asApp(db.sql, (tx) => tx`UPDATE stream_followups SET kind = 'recap'`),
      ).rejects.toThrow(/permission denied/);
      await sql.begin((tx) => forgetTwitchChannel(tx, { twitchUserId, now: at(91) }));
      expect(await followupsOf(creatorId)).toEqual([]);
      const [left] = await db.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM stream_followups f
        WHERE NOT EXISTS (SELECT 1 FROM streams s WHERE s.id = f.stream_id)
      `;
      expect(left?.n).toBe(0);
    });
  });

  it('lets the founders name a game for titles, with no empty or endless list', async () => {
    const name = (names: (string | null)[]) =>
      asApp(db.sql, async (tx) => {
        const [game] = await tx<{ names: string[] }[]>`
          UPDATE games SET stream_names = ${names as string[]}::text[] WHERE slug = 'szr'
          RETURNING stream_names AS names
        `;
        return game?.names;
      });
    expect(await name(['SZR', 'SZR Racing'])).toEqual(['SZR', 'SZR Racing']);
    expect(await name([])).toEqual([]);
    for (const bad of [[''], [null], Array(11).fill('x')]) {
      await expect(name(bad)).rejects.toThrow(/check constraint/);
    }
    // Until they do, no game is known by a name.
    const [none] = await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM games WHERE stream_names <> '{}'
    `;
    expect(none?.n).toBe(0);
  });
});
