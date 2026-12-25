import { BadgeEventsResponse, BadgeSettings } from '@sp/api-contract';
import { saveBadgeSettings, setSwitch, settleOrder, type BadgeChange } from '@sp/db';
import { seedOrder, type OrderToSeed } from '@sp/db/fixtures';
import { Value } from 'typebox/value';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { errorCode, useGameApi, type TestDevice, type TestLicence } from './test-helpers';

const game = useGameApi();
beforeEach(() => {
  game.clock.now = new Date('2027-03-01T10:00:00Z');
});

describe('the badge of a creator copy (plan 8.2, 9.6)', () => {
  let maya: TestLicence;
  let pc: TestDevice;
  let creatorId = '';
  let code = '';
  beforeAll(async () => {
    maya = await game.licence('creator');
    pc = await game.device(maya);
    const [row] = await game.db.sql<{ creator_id: string; code: string }[]>`
      SELECT k.creator_id, k.code FROM creator_codes k JOIN creators c ON c.id = k.creator_id
      WHERE c.user_id = ${maya.userId}
    `;
    creatorId = row?.creator_id ?? '';
    code = row?.code ?? '';
  });

  const settings = async (from = pc) => (await game.get(from, '/creator-badge')).json<object>();
  const poll = async (since?: string, at: 0 | 1 = 0) => {
    const query = since === undefined ? '' : `?since=${since}`;
    const answer = await game.get(pc, `/creator-badge/events${query}`, at);
    expect(answer.statusCode, answer.body).toBe(200);
    expect(Value.Check(BadgeEventsResponse, answer.json())).toBe(true);
    return answer.json<BadgeEventsResponse>();
  };
  /** Somebody buys a game with the code, and the worker settles it, twice. */
  const buys = async ({ coded = true, ...wanted }: OrderToSeed & { coded?: boolean } = {}) => {
    const { orderId } = await seedOrder(game.db.sql, {
      ...{ attribution: null, at: new Date('2027-03-01T10:00:00Z') },
      ...(coded ? { code } : {}),
      ...wanted,
    });
    const settles = { sql: game.process().sql, clock: () => game.clock.now };
    for (let n = 0; n < 2; n += 1) await settleOrder(settles, orderId, null);
  };
  /** What that writes once a sale has passed its checks. */
  const sale = (slug = 'horror', at = new Date('2027-03-01T10:00:00Z'), isTest = false) =>
    game.process().sql`
      INSERT INTO sale_events (creator_id, game_id, kind, is_test, created_at)
      SELECT ${creatorId}, id, 'sale', ${isTest}, ${at} FROM games WHERE slug = ${slug}
    `;

  it('gives the text, the tag and how to show them', async () => {
    const answer = await game.get(pc, '/creator-badge');
    expect(answer.statusCode, answer.body).toBe(200);
    expect(Value.Check(BadgeSettings, answer.json())).toBe(true);
    expect(answer.json()).toEqual({
      enabled: true,
      text: `Code ${code} - streamerpay.example`,
      label: 'Code',
      code,
      site: 'streamerpay.example',
      tag: 'AFFILIATE',
      position: null,
      size: 'M',
      opacity: 90,
      sale_flash: false,
    });
    // As the dashboard saves what the streamer changes there.
    const set = (change: BadgeChange) =>
      saveBadgeSettings(game.process().sql, creatorId, change, game.clock.now);
    await set({ corner: 'top_right', size: 'S', opacity: 100, saleFlash: true });
    expect(await settings()).toMatchObject({
      ...{ enabled: true, position: 'top_right', size: 'S', opacity: 100, sale_flash: true },
    });
    await set({ enabled: false, corner: null });
    expect(await settings()).toMatchObject({ enabled: false, code, position: null, size: 'S' });
    await game.db.sql`DELETE FROM badge_settings`;
  });

  it('is off while the streamer has no code that works', async () => {
    const become = (status: string) =>
      game.db.sql`UPDATE creators SET status = ${status} WHERE id = ${creatorId}`;
    await become('suspended');
    const off = await settings();
    await become('active');
    expect(Value.Check(BadgeSettings, off)).toBe(true);
    expect(off).toMatchObject({ enabled: false, code: null, text: 'streamerpay.example' });
    expect(await settings()).toMatchObject({ enabled: true, code });
  });

  it('is for a creator copy only', async () => {
    for (const path of ['/creator-badge', '/creator-badge/events']) {
      for (const kind of ['purchase', 'review', 'playtest'] as const) {
        const other = await game.device(await game.licence(kind));
        const refused = await game.get(other, path);
        expect([kind, refused.statusCode, errorCode(refused)]).toEqual([
          kind,
          403,
          'wrong_licence_kind',
        ]);
      }
      const nobody = await game.get(null, path);
      expect([nobody.statusCode, errorCode(nobody)]).toEqual([401, 'licence_required']);
    }
  });

  it('tells of each sale once, from when the game asked first', async () => {
    await sale();
    const start = await poll();
    expect(start).toEqual({ cursor: expect.any(String) as string, interval: 30, events: [] });
    expect(await poll(start.cursor)).toEqual(start);

    await sale('cozy', new Date('2027-03-01T10:00:10Z'));
    await sale('horror', new Date('2027-03-01T10:00:20Z'), true);
    // Whichever process answers.
    const news = await poll(start.cursor, 1);
    expect(news.events).toEqual([
      {
        id: expect.any(String) as string,
        game: 'cozy',
        occurred_at: '2027-03-01T10:00:10.000Z',
        test: false,
      },
      { id: news.cursor, game: 'horror', occurred_at: '2027-03-01T10:00:20.000Z', test: true },
    ]);
    expect(await poll(start.cursor)).toEqual(news);
    expect((await poll(news.cursor)).events).toEqual([]);
    // A cursor that we never gave starts again from now. One that cannot be ours is a mistake.
    for (const odd of ['x', 'c', 'c-1', 'c99999999999', 'c999']) {
      expect(await poll(odd), odd).toEqual({ ...news, events: [] });
    }
    const refused = await game.get(pc, '/creator-badge/events?since=%27%20OR%201');
    expect([refused.statusCode, errorCode(refused)]).toEqual([400, 'invalid_request']);
  });

  it('stays quiet while the founders have paused alerts, and about that time ever after', async () => {
    const { cursor } = await poll();
    const { userId: founderId } = await game.licence();
    await game.db.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
    const run = (on: boolean) =>
      setSwitch(game.process().sql, 'overlay_alerts', on, { founderId, reason: 'A wrong alert' });
    await run(false);
    await sale();
    const paused = await poll(cursor);
    await run(true);
    expect(paused.events).toEqual([]);
    expect((await poll(paused.cursor)).events).toEqual([]);
    await sale('cozy');
    expect((await poll(paused.cursor)).events).toMatchObject([{ game: 'cozy' }]);
  });

  it('hears once of each sale that counts, and of no other', async () => {
    const { cursor } = await poll();
    await buys();
    await buys({ buyer: { userId: maya.userId }, game: 'cozy' });
    await buys({ coded: false });
    const { events } = await poll(cursor);
    expect(events).toEqual([
      {
        ...{ id: expect.any(String) as string, game: 'horror', test: false },
        occurred_at: '2027-03-01T10:00:00.000Z',
      },
    ]);
  });

  it('AT-37 says nothing of a price, a country, a buyer or earnings', async () => {
    const { cursor } = await poll();
    await sale();
    const { events } = await poll(cursor);
    expect(events.map((event) => Object.keys(event).sort())).toEqual([
      ['game', 'id', 'occurred_at', 'test'],
    ]);
    const said = JSON.stringify([await settings(), events]);
    expect(said).not.toMatch(/price|cents|amount|\$|country|buyer|email|earn|commission/i);
  });
});
