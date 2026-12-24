import { migrate, watchTwitchChannel } from '@sp/db';
import { twitchHelix, type TwitchEvent } from '@sp/integrations';
import { FIXTURE_CHANNEL, TwitchStandIn, type ListedStream } from '@sp/integrations/fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  handleOffline,
  handleOnline,
  handleUpdate,
  LISTING_MINUTES,
  LOOK_AGAIN_SECONDS,
  type StreamDeps,
} from './streams';

const USER = FIXTURE_CHANNEL.id;
const SECOND = '141981765';
const OURS = '900001';
const EVENING = new Date('2026-12-24T18:00:00.000Z');
/** Minutes into the evening. */
const at = (minutes: number) => new Date(EVENING.getTime() + minutes * 60_000);

type Of<Type extends TwitchEvent['type']> = Omit<Extract<TwitchEvent, { type: Type }>, 'type'>;

describe('detecting streams on Twitch (plan 10.1, T43)', () => {
  const db = useTestDatabase();
  let sql: postgres.Sql;
  let creatorId: string;
  let twitch: TwitchStandIn;
  let deps: StreamDeps;

  beforeAll(async () => {
    await migrate(db.url);
    sql = postgres(db.url, {
      max: 4,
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
    await db.sql`
      UPDATE games SET twitch_category_id = ${OURS}, stream_names = ARRAY['Night Shift']
      WHERE slug = 'horror'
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
    await watch(USER);
    twitch = new TwitchStandIn();
    deps = { sql, helix: twitchHelix(twitch.settings) };
  });

  const stream = (given: Partial<ListedStream> = {}): ListedStream => ({
    id: '40952121085',
    gameId: OURS,
    gameName: 'Horror game',
    title: 'Night one, lights off',
    startedAt: at(0),
    ...given,
  });
  const another = { gameId: '512953', gameName: 'Elden Ring', title: 'MossyRook vs Malenia' };

  const online = (given: Partial<Of<'stream.online'>> = {}, now = at(0.2)) =>
    handleOnline(
      deps,
      { type: 'stream.online', userId: USER, startedAt: at(0), at: at(0.1), ...given },
      now,
    );
  /** Looked at a minute after it was sent, as the job does. */
  const update = (given: Partial<Of<'channel.update'>> & { at: Date }, now?: Date) =>
    handleUpdate(
      deps,
      { type: 'channel.update', userId: USER, title: '', categoryId: null, ...given },
      now ?? new Date(+given.at + 60_000),
    );
  /** Looked at long after, when Twitch's list can be believed, unless said otherwise. */
  const offline = (given: Partial<Of<'stream.offline'>> & { at: Date }, now = at(500)) =>
    handleOffline(deps, { type: 'stream.offline', userId: USER, streamId: null, ...given }, now);

  const status = async () => {
    const [row] = await db.sql<{ is_live: boolean; since: Date }[]>`
      SELECT is_live, since FROM live_status WHERE creator_id = ${creatorId}
    `;
    return row && [row.is_live, row.since];
  };
  const rows = async () => {
    const found = await db.sql<
      { id: string; game: string | null; title: string; ended_at: Date | null; by: string[] }[]
    >`
      SELECT s.platform_stream_id AS id, g.slug AS game, s.title, s.ended_at,
             ARRAY(SELECT e->>'by' FROM jsonb_array_elements(s.evidence->'seen') e) AS by
      FROM streams s LEFT JOIN games g ON g.id = s.game_id ORDER BY s.started_at
    `;
    return [...found];
  };
  /** The one stream of the tests below, still on. */
  const horror = { id: '40952121085', game: 'horror', title: 'Night one, lights off' };

  describe('stream.online', () => {
    it('makes the streamer live at once, and records a stream of our category', async () => {
      twitch.live.set(USER, stream());
      expect(await online()).toBe('live with one of our games');
      expect(await status()).toEqual([true, at(0)]);
      expect(await rows()).toEqual([{ ...horror, ended_at: null, by: ['category'] }]);
    });

    it.each([
      ['their code', 'Later tonight! code MOSSYROOK', null, 'code'],
      ['the name of a game', 'SZR first look | !game', 'szr', 'name'],
    ])('records a stream with %s in its title, whatever its category', async (...given) => {
      const [, title, game, by] = given;
      twitch.live.set(USER, stream({ ...another, title }));
      expect(await online()).toBe('live with one of our games');
      expect(await rows()).toEqual([{ ...horror, game, title, ended_at: null, by: [by] }]);
      // Nothing of the game they are in.
      const [everything] = await db.sql<{ text: string }[]>`SELECT s::text AS text FROM streams s`;
      expect(everything?.text).not.toMatch(/512953|Elden/);
    });

    it('stores nothing but the live status of any other stream', async () => {
      twitch.live.set(USER, stream(another));
      expect(await online()).toBe('live');
      expect(await status()).toEqual([true, at(0)]);
      expect(await rows()).toEqual([]);
    });

    it('looks again while Twitch does not list the stream, and not for ever', async () => {
      const again = { again: LOOK_AGAIN_SECONDS, why: 'Twitch does not list the stream yet' };
      expect(LOOK_AGAIN_SECONDS).toBeGreaterThanOrEqual(30);
      expect(LOOK_AGAIN_SECONDS).toBeLessThanOrEqual(60);
      expect(await online({}, at(0.2))).toEqual(again);
      // Live from the first moment, though, which is what "never while live" needs.
      expect(await status()).toEqual([true, at(0)]);
      // Listed with neither title nor category, or with the stream before this one.
      twitch.live.set(USER, stream({ gameId: '', gameName: '', title: '' }));
      expect(await online({}, at(1))).toEqual(again);
      twitch.live.set(USER, stream({ id: '1', title: 'Night zero', startedAt: at(-90) }));
      expect(await online({}, at(2))).toEqual(again);
      expect(await rows()).toEqual([]);
      twitch.live.set(USER, stream());
      expect(await online({}, at(3))).toBe('live with one of our games');
      twitch.live.delete(USER);
      expect(await online({}, at(LISTING_MINUTES + 0.2))).toBe('Twitch did not list the stream');
      expect(await status()).toEqual([true, at(0)]);
    });

    it('does not ask Twitch about a stream that is over, or a channel we do not watch', async () => {
      await offline({ at: at(30) });
      twitch.live.set(USER, stream());
      twitch.calls.length = 0;
      expect(await online({}, at(31))).toBe('over already');
      expect(await online({ userId: '555000111' }, at(31))).toBe('not watched');
      expect(twitch.calls).toEqual([]);
      expect(await status()).toEqual([false, at(30)]);
    });

    it('lets Twitch say whose end it was that was handled before a start', async () => {
      // Restarted: word of the end was sent last and handled first.
      const start = { startedAt: at(60.2), at: at(60.3) };
      const first = async () => {
        await db.sql`DELETE FROM live_status`;
        twitch.live.set(USER, stream(another));
        await online();
        await offline({ streamId: horror.id, at: at(60.4) });
      };
      await first();
      twitch.calls.length = 0;
      const again = { again: 294, why: 'waits for Twitch to list what is on by now' };
      expect(await online(start, at(60.5))).toEqual(again);
      expect(twitch.calls).toEqual([]);
      twitch.live.set(USER, stream({ id: '2', startedAt: at(60.2) }));
      expect(await online(start, at(65.4))).toBe('live with one of our games');
      expect(await status()).toEqual([true, at(60.2)]);
      expect(await rows()).toMatchObject([{ id: '2', ended_at: null }]);
      // It was the end of this one, a short stream, when Twitch does not list it by then.
      await first();
      twitch.live.clear();
      expect(await online(start, at(65.4))).toBe('over already');
      expect(await status()).toEqual([false, at(60.4)]);
    });

    it('leaves the event for another try when Twitch does not answer', async () => {
      twitch.fail(503, /^GET streams/, 2);
      await expect(online()).rejects.toThrow('HTTP 503');
      expect(await status()).toEqual([true, at(0)]);
    });
  });

  describe('channel.update', () => {
    beforeEach(async () => {
      twitch.live.set(USER, stream(another));
      await online();
    });

    it('records the stream when it switches to one of our games', async () => {
      const news = { title: 'Horror now', categoryId: OURS, at: at(40) };
      // Not before what was sent earlier has had time to come.
      expect(await update(news, at(40.5))).toEqual({
        again: 30,
        why: 'waits for what was sent before it',
      });
      expect(await rows()).toEqual([]);
      // Twitch's list still has the game before: the event knows better.
      expect(await update(news)).toBe('live with one of our games');
      expect(await rows()).toEqual([
        { ...horror, title: 'Horror now', ended_at: null, by: ['category'] },
      ]);
    });

    it('keeps the stream when it switches again, with every reason it was ours', async () => {
      await update({ title: 'Horror now', categoryId: OURS, at: at(40) });
      await update({ title: 'SZR next', at: at(60) });
      await update({ title: 'Late: code MOSSYROOK', at: at(50) });
      expect(await rows()).toEqual([
        {
          ...horror,
          game: 'szr',
          title: 'SZR next',
          ended_at: null,
          by: ['category', 'name', 'code'],
        },
      ]);
    });

    it('does not take a title set for the next stream for this one’s', async () => {
      // The end of the first stream, handled after the update, and Twitch still lists it.
      await offline({ streamId: '40952121085', at: at(60) });
      const next = { title: 'Horror tonight', categoryId: OURS, at: at(60.5) };
      expect(await update(next)).toBe('over already');
      // Nor when the next stream is on by then: its own look finds what it is about.
      twitch.live.set(USER, stream({ id: '2', startedAt: at(61), title: 'Horror tonight' }));
      expect(await update(next, at(62))).toBe('from before the stream');
      expect(await rows()).toEqual([]);
      expect(await online({ startedAt: at(61), at: at(61.1) }, at(62))).toMatch(/our games/);
      expect(await rows()).toHaveLength(1);
    });

    it('waits for Twitch to list a stream it says is on, and for nothing otherwise', async () => {
      twitch.live.clear();
      const news = { title: 'Horror now', categoryId: OURS, at: at(2) };
      expect(await update(news)).toMatchObject({ again: LOOK_AGAIN_SECONDS });
      expect(await update(news, at(8))).toBe('Twitch did not list the stream');
      await offline({ at: at(10) });
      expect(await update({ ...news, at: at(11) })).toBe('not live');
      expect(await rows()).toEqual([]);
    });

    it('stores nothing when the game was taken off our list meanwhile', async () => {
      expect(await update({ title: 'x', categoryId: '777', at: at(40) })).toBe('live');
      expect(await update({ userId: SECOND, title: 'SZR', at: at(40) })).toBe('not live');
      twitch.live.set(SECOND, stream());
      expect(await update({ userId: SECOND, title: 'SZR', at: at(40) })).toBe('not watched');
      expect(await rows()).toEqual([]);
    });
  });

  describe('stream.offline', () => {
    beforeEach(async () => {
      twitch.live.set(USER, stream());
      await online();
      twitch.calls.length = 0;
    });
    const followups = async () => {
      const found = await db.sql<{ kind: string; due_at: Date }[]>`
        SELECT kind, due_at FROM stream_followups ORDER BY kind
      `;
      return found.map((row) => [row.kind, row.due_at]);
    };

    it('ends the stream and schedules the activation check and the recap', async () => {
      expect(await offline({ streamId: horror.id, at: at(90) })).toMatch(/^offline, ended 1/);
      expect(await status()).toEqual([false, at(90)]);
      expect(await rows()).toMatchObject([{ ...horror, ended_at: at(90) }]);
      expect(await followups()).toEqual([
        ['activation_check', at(90)],
        ['recap', at(150)],
      ]);
      // Nothing about it was unclear, so nobody had to be asked.
      expect(twitch.calls).toEqual([]);
    });

    it('waits for Twitch’s list when the end comes just after a start, and believes it', async () => {
      // Restarted: word of the new stream came first, and that of the end was sent once more.
      twitch.live.set(USER, stream({ id: '2', startedAt: at(30) }));
      await online({ startedAt: at(30), at: at(30.1) }, at(30.2));
      twitch.calls.length = 0;
      const end = { streamId: horror.id, at: at(32) };
      const again = { again: 5 * 60, why: 'waits for Twitch to list what is on by now' };
      expect(await offline(end, at(32))).toEqual(again);
      // Meanwhile they count as live.
      expect(await status()).toEqual([true, at(30)]);
      expect(twitch.calls).toEqual([]);
      expect(await offline(end, at(37))).toBe('still live, ended 0 of our streams');
      expect(await status()).toEqual([true, at(30)]);
      expect((await rows()).map((row) => row.ended_at)).toEqual([at(30), null]);
      // The second was a short one, which Twitch lists still: it is the one that ended.
      expect(await offline({ streamId: '2', at: at(33) }, at(38))).toMatch(/^offline, ended 1/);
      expect(await status()).toEqual([false, at(33)]);
    });

    it('is tried again when Twitch does not say what is on', async () => {
      twitch.fail(503, /^GET streams/, 2);
      const end = { streamId: horror.id, at: at(4) };
      await expect(offline(end)).rejects.toThrow('HTTP 503');
      expect(await status()).toEqual([true, at(0)]);
      expect(await offline(end)).toMatch(/^offline, ended 1/);
      expect(await status()).toEqual([false, at(4)]);
    });

    it('works without the stream’s ID, as Twitch sent it before June 2026', async () => {
      twitch.live.set(USER, stream({ id: '2', startedAt: at(6.5) }));
      expect(await offline({ at: at(6.6) })).toBe('still live, ended 1 of our streams');
      expect(await status()).toEqual([true, at(6.5)]);
      twitch.live.delete(USER);
      expect(await offline({ at: at(9) })).toBe('offline, ended 0 of our streams');
      expect(await status()).toEqual([false, at(9)]);
    });

    it('takes another look when a start is handled while it asks', async () => {
      // The end of a long stream, about to be written, and word of the next comes in between.
      const newer = stream({ id: '2', startedAt: at(90.2) });
      let asked = 0;
      const racing = new Proxy(sql, {
        get: (target, key) => {
          if (key === 'begin') {
            return async (...args: Parameters<typeof sql.begin>) => {
              asked += 1;
              if (asked === 1) {
                twitch.live.set(USER, newer);
                await online({ startedAt: at(90.2), at: at(90.3) }, at(90.5));
              }
              return target.begin(...args);
            };
          }
          return Reflect.get(target, key) as unknown;
        },
      });
      const end = {
        type: 'stream.offline',
        userId: USER,
        streamId: horror.id,
        at: at(90.4),
      } as const;
      expect(await handleOffline({ ...deps, sql: racing }, end, at(90.6))).toMatchObject({
        why: 'waits for Twitch to list what is on by now',
      });
      expect(await status()).toEqual([true, at(90.2)]);
      expect((await rows()).map((row) => row.ended_at)).toEqual([at(90.2), null]);
    });

    it('keeps a streamer with two channels live while the other is', async () => {
      await watch(SECOND);
      twitch.live.set(SECOND, stream({ id: '2', startedAt: at(20) }));
      await online({ userId: SECOND, startedAt: at(20), at: at(20.1) }, at(20.2));
      twitch.live.delete(USER);
      expect(await offline({ streamId: horror.id, at: at(90) })).toBe(
        'still live, ended 1 of our streams',
      );
      expect(await status()).toEqual([true, at(20)]);
      expect((await rows()).map((row) => row.ended_at)).toEqual([at(90), null]);
      twitch.live.delete(SECOND);
      await offline({ userId: SECOND, streamId: '2', at: at(100) });
      expect(await status()).toEqual([false, at(100)]);
    });

    it('is nothing to us on a channel we do not watch', async () => {
      expect(await offline({ userId: '555000111', at: at(90) })).toBe('not watched');
      expect(await status()).toEqual([true, at(0)]);
    });
  });
});
