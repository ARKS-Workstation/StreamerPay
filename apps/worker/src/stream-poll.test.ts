import { Writable } from 'node:stream';

import {
  dueFollowups,
  forgetTwitchChannel,
  makeStreamRecap,
  migrate,
  watchTwitchChannel,
} from '@sp/db';
import { createLogger } from '@sp/domain';
import { TwitchApiError, twitchHelix } from '@sp/integrations';
import { TwitchStandIn, type ListedStream } from '@sp/integrations/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { JobContext } from './jobs';
import { streamPoll, streamPollJob, type StreamPollDeps } from './stream-poll';
import { handleOffline, handleOnline } from './streams';

const CHANNEL = '141980701';
const SECOND = '141980702';
const HORROR = '1900000001';
const OTHER = { gameId: '1745202732', gameName: 'Elden Ring' };
const EVENING = new Date('2026-12-24T18:00:00.000Z');
/** Minutes into the evening. */
const at = (minutes: number) => new Date(EVENING.getTime() + minutes * 60_000);

describe('the ten-minute look at what Twitch lists (plan 10.1)', () => {
  const db = useTestDatabase();
  let sql: postgres.Sql;
  let creatorId: string;
  let twitch: TwitchStandIn;
  let deps: StreamPollDeps & { helix: ReturnType<typeof twitchHelix> };
  let poll: ReturnType<typeof streamPoll>;
  let minute = 0;

  beforeAll(async () => {
    await migrate(db.url);
    sql = postgres(db.url, {
      // As many as the worker has.
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    const [creator] = await db.sql<{ id: string }[]>`
      WITH u AS (
        INSERT INTO users (email, email_normalized)
        VALUES ('mossyrook@example.test', 'mossyrook@example.test') RETURNING id
      )
      INSERT INTO creators (user_id, handle) SELECT id, 'mossyrook' FROM u RETURNING id
    `;
    creatorId = creator?.id ?? '';
    await db.sql`
      INSERT INTO creator_codes (code, creator_id, is_primary)
      VALUES ('MOSSYROOK', ${creatorId}, true)
    `;
    await db.sql`UPDATE games SET stream_names = ARRAY['SZR'] WHERE slug = 'szr'`;
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  const watch = (twitchUserId: string) =>
    sql.begin((tx) => watchTwitchChannel(tx, { creatorId, twitchUserId, now: EVENING }));

  beforeEach(async () => {
    await db.sql`DELETE FROM streams`;
    await db.sql`DELETE FROM live_status`;
    await db.sql`DELETE FROM eventsub_subscriptions`;
    await db.sql`UPDATE games SET twitch_category_id = ${HORROR} WHERE slug = 'horror'`;
    await watch(CHANNEL);
    twitch = new TwitchStandIn();
    deps = { sql, helix: twitchHelix(twitch.settings), clock: () => at(minute) };
    poll = streamPoll(deps);
  });

  const lookAt = (minutes: number) => {
    minute = minutes;
    return poll();
  };
  const stream = (given: Partial<ListedStream> = {}): ListedStream => ({
    id: '9100000001',
    gameId: HORROR,
    gameName: 'Horror game',
    title: 'Night one, lights off',
    startedAt: at(0),
    ...given,
  });
  const online = (from: number, userId = CHANNEL) =>
    handleOnline(
      deps,
      { type: 'stream.online', userId, startedAt: at(from), at: at(from + 0.1) },
      at(from + 0.2),
    );
  const offline = (minutes: number, streamId: string | null, now: number) =>
    handleOffline(
      deps,
      { type: 'stream.offline', userId: CHANNEL, streamId, at: at(minutes) },
      at(now),
    );

  const status = async () => {
    const [row] = await db.sql<{ is_live: boolean; since: Date }[]>`
      SELECT is_live, since FROM live_status
    `;
    return row && [row.is_live, row.since];
  };
  const rows = async () => {
    const found = await db.sql<
      { id: string; game: string | null; ended: Date | null; by: string[] }[]
    >`
      SELECT s.platform_stream_id AS id, g.slug AS game, s.ended_at AS ended,
             ARRAY(SELECT e->>'by' FROM jsonb_array_elements(s.evidence->'seen') e) AS by
      FROM streams s LEFT JOIN games g ON g.id = s.game_id ORDER BY s.started_at, s.id
    `;
    return [...found];
  };
  const none = { categories: 1, ours: 0, others: 0, complete: true, ended: 0 };
  const night = { id: '9100000001', game: 'horror', by: ['category'] };

  describe('streams in our games’ categories', () => {
    it('finds a stream of ours that no event told us about', async () => {
      twitch.live.set(CHANNEL, stream());
      expect(await lookAt(5)).toEqual({ ...none, ours: 1 });
      expect(await status()).toEqual([true, at(0)]);
      expect(await rows()).toEqual([{ ...night, ended: null }]);
      // Seen again, or its event after all: nothing more.
      expect(await lookAt(15)).toEqual({ ...none, ours: 1 });
      expect(await online(0)).toBe('live with one of our games');
      expect(await rows()).toEqual([{ ...night, ended: null }]);
    });

    it('adds up how many are watching a stream of ours, once for each look (P35)', async () => {
      const watching = async () => {
        const [row] = await db.sql<{ seen: number; looks: number }[]>`
          SELECT viewers_seen::int AS seen, viewer_looks AS looks FROM streams
        `;
        return row && [row.seen, row.looks];
      };
      // What the event itself found is not one of the looks, which come every ten minutes.
      twitch.live.set(CHANNEL, stream({ viewers: 900 }));
      await online(0);
      expect(await watching()).toEqual([0, 0]);
      const counts = [40, 65, 0];
      for (const [look, viewers] of counts.entries()) {
        twitch.live.set(CHANNEL, stream({ viewers }));
        await lookAt(5 + look * 10);
      }
      expect(await watching()).toEqual([105, 3]);
      // By its title, in no category of ours: still one look.
      const title = 'NightShift, night two';
      await db.sql`UPDATE games SET stream_names = ARRAY['NightShift'] WHERE slug = 'horror'`;
      twitch.live.set(CHANNEL, stream({ gameId: '509658', gameName: 'Talk', title, viewers: 15 }));
      await lookAt(35);
      expect(await watching()).toEqual([120, 4]);
    });

    it('counts everyone else’s, and says and keeps nothing else about them (AT-38)', async () => {
      const strangers = Array.from({ length: 120 }, (_, i) => ({
        userId: String(5_550_001_000 + i),
        id: String(7_770_001_000 + i),
      }));
      for (const { userId, id } of strangers) {
        twitch.live.set(userId, stream({ id, title: 'A stranger, code MOSSYROOK' }));
      }
      twitch.live.set(CHANNEL, stream());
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
      minute = 5;
      const context = { log, signal: new AbortController().signal } as unknown as JobContext;
      await streamPollJob(deps).handler({}, context);
      expect(await rows()).toHaveLength(1);

      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({ ...none, ours: 1, others: 120 });
      const theirs = [...strangers.flatMap(({ userId, id }) => [userId, id]), 'stranger'];
      expect(theirs.filter((word) => lines.join('').includes(word))).toEqual([]);
      const tables = await db.sql<{ name: string }[]>`
        SELECT quote_ident(table_schema) || '.' || quote_ident(table_name) AS name
        FROM information_schema.tables
        WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')
      `;
      expect(tables.length).toBeGreaterThan(40);
      for (const { name } of tables) {
        const found = await db.sql.unsafe(
          `SELECT 1 FROM ${name} t, unnest($1::text[]) w WHERE position(w IN t::text) > 0 LIMIT 1`,
          [theirs],
        );
        expect({ name, found: found.length }).toEqual({ name, found: 0 });
      }
    });

    it('takes a stream we know of as ours once it moves to our category', async () => {
      twitch.live.set(CHANNEL, stream({ ...OTHER, title: 'Malenia' }));
      await online(0);
      expect(await lookAt(15)).toEqual(none);
      expect(await rows()).toEqual([]);
      twitch.live.set(CHANNEL, stream());
      expect(await lookAt(25)).toEqual({ ...none, ours: 1 });
      expect(await rows()).toEqual([{ ...night, ended: null }]);
    });

    it('leaves it the game it was seen under, and so its recap, whatever else its title names', async () => {
      await db.sql`
        UPDATE games SET status = 'on_sale', notify_closed_at = ${at(-60)} WHERE slug = 'horror'
      `;
      await db.sql`UPDATE games SET stream_names = ARRAY['Moss Garden'] WHERE slug = 'cozy'`;
      const title = 'Horror tonight, Moss Garden tomorrow';
      twitch.live.set(CHANNEL, stream({ title }));
      await lookAt(5);
      await lookAt(75);
      // The last minutes are for the chat, under the same title.
      twitch.live.set(CHANNEL, stream({ title, gameId: '509658', gameName: 'Talk' }));
      await lookAt(85);
      await lookAt(95);
      await offline(100, night.id, 106);
      expect(await rows()).toEqual([{ ...night, by: ['category', 'name'], ended: at(100) }]);
      const now = at(160);
      const [streamId = ''] = await dueFollowups(sql, { kind: 'recap', now, limit: 10 });
      expect(await makeStreamRecap(sql, { streamId, now })).toBe(true);
    });
  });

  describe('while a game has no category', () => {
    it('goes by the title and the code of who we know is live', async () => {
      await db.sql`UPDATE games SET twitch_category_id = NULL`;
      twitch.live.set(CHANNEL, stream({ ...OTHER, title: 'Malenia' }));
      await online(0);
      twitch.calls.length = 0;
      expect(await lookAt(15)).toEqual({ ...none, categories: 0 });
      // One call, by the channel: with no category to ask about, there is none by category.
      expect(twitch.calls).toEqual(['GET streams']);
      expect(await rows()).toEqual([]);

      twitch.live.set(CHANNEL, stream({ ...OTHER, title: 'SZR first look' }));
      await lookAt(25);
      const szr = { ...night, game: 'szr', by: ['name'], ended: null };
      expect(await rows()).toEqual([szr]);
      twitch.live.set(CHANNEL, stream({ ...OTHER, title: 'Chill, code MOSSYROOK' }));
      await lookAt(35);
      expect(await rows()).toEqual([{ ...szr, by: ['name', 'code'] }]);
    });

    it('asks Twitch nothing when nobody is live', async () => {
      await db.sql`UPDATE games SET twitch_category_id = NULL`;
      expect(await lookAt(5)).toEqual({ ...none, categories: 0 });
      expect(twitch.calls).toEqual([]);
    });
  });

  describe('streams that stopped without a word', () => {
    /** Live from 0 with our game, and gone from Twitch's list after the look at 15. */
    const goneAfter15 = async () => {
      twitch.live.set(CHANNEL, stream());
      await online(0);
      expect(await lookAt(15)).toEqual({ ...none, ours: 1 });
      twitch.live.clear();
    };

    it('ends them on the second look, as of the first', async () => {
      await goneAfter15();
      expect(await lookAt(25)).toEqual(none);
      expect(await status()).toEqual([true, at(0)]);
      expect(await lookAt(35)).toEqual({ ...none, ended: 1 });
      expect(await status()).toEqual([false, at(25)]);
      expect(await rows()).toEqual([{ ...night, ended: at(25) }]);
      const followups = await db.sql`SELECT kind, due_at FROM stream_followups ORDER BY kind`;
      expect([...followups]).toEqual([
        { kind: 'activation_check', due_at: at(25) },
        { kind: 'recap', due_at: at(85) },
      ]);
      expect(await lookAt(45)).toEqual(none);
      // The word comes after all, and it knows better when that was.
      await offline(17, night.id, 50);
      expect(await rows()).toEqual([{ ...night, ended: at(17) }]);
    });

    it('ends nothing for one miss, or for the same look tried again', async () => {
      await goneAfter15();
      await lookAt(25);
      expect(await lookAt(26)).toEqual(none);
      twitch.live.set(CHANNEL, stream());
      expect(await lookAt(35)).toEqual({ ...none, ours: 1 });
      twitch.live.clear();
      expect(await lookAt(45)).toEqual(none);
      expect(await status()).toEqual([true, at(0)]);
      expect(await rows()).toEqual([{ ...night, ended: null }]);
      expect((await lookAt(55)).ended).toBe(1);
      expect(await rows()).toEqual([{ ...night, ended: at(45) }]);
    });

    it('ends nothing when Twitch does not answer', async () => {
      await goneAfter15();
      await lookAt(25);
      // The client asks twice.
      twitch.fail(503, /^GET streams/, 2);
      await expect(lookAt(35)).rejects.toBeInstanceOf(TwitchApiError);
      // Nor when only the second question fails: Twitch has answered the first by then.
      await db.sql`UPDATE games SET twitch_category_id = NULL`;
      twitch.fail(503, /^GET streams/, 2);
      await expect(lookAt(36)).rejects.toBeInstanceOf(TwitchApiError);
      expect(await status()).toEqual([true, at(0)]);
      // The look that does get an answer is the second one.
      expect((await lookAt(45)).ended).toBe(1);
      expect(await rows()).toEqual([{ ...night, ended: at(25) }]);
    });

    it('leaves a stream that has begun since, though nobody told of the end before it', async () => {
      await goneAfter15();
      await lookAt(25);
      twitch.live.set(CHANNEL, stream({ id: '9100000002', startedAt: at(32) }));
      await online(32);
      twitch.live.clear();
      // Too young to be missing at 35, and missing for the first time at 45.
      for (const minutes of [35, 45]) expect(await lookAt(minutes)).toEqual(none);
      expect(await status()).toEqual([true, at(32)]);
      expect(await rows()).toEqual([
        { ...night, ended: at(32) },
        { ...night, id: '9100000002', ended: null },
      ]);
      expect((await lookAt(55)).ended).toBe(1);
      expect(await status()).toEqual([false, at(45)]);
    });

    it('leaves a stream that begins while it looks', async () => {
      await goneAfter15();
      await lookAt(25);
      const { streamsByUser } = deps.helix;
      deps.helix.streamsByUser = async (ids, options) => {
        const listed = await streamsByUser(ids, options);
        deps.helix.streamsByUser = streamsByUser;
        twitch.live.set(CHANNEL, stream({ id: '9100000002', startedAt: at(34.9) }));
        await online(34.9);
        return listed;
      };
      expect(await lookAt(35)).toEqual(none);
      expect(await status()).toEqual([true, at(34.9)]);
    });

    it('takes a streamer with two channels for live while either is', async () => {
      await watch(SECOND);
      await goneAfter15();
      twitch.live.set(SECOND, stream({ id: '9200000001', startedAt: at(20) }));
      for (const minutes of [25, 35, 45]) {
        expect(await lookAt(minutes)).toEqual({ ...none, ours: 1 });
      }
      expect((await status())?.[0]).toBe(true);
      twitch.live.clear();
      await lookAt(55);
      expect((await lookAt(65)).ended).toBe(1);
      expect(await status()).toEqual([false, at(55)]);
      // Both of their streams have ended with it.
      expect((await rows()).map(({ ended }) => ended)).toEqual([at(55), at(55)]);
    });

    it('forgets who has left', async () => {
      await goneAfter15();
      await lookAt(25);
      await sql.begin((tx) => forgetTwitchChannel(tx, { twitchUserId: CHANNEL, now: at(30) }));
      expect(await lookAt(35)).toEqual(none);
      expect(await status()).toBeUndefined();
      expect(await rows()).toEqual([]);
    });
  });
});
