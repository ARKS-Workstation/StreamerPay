import { randomUUID } from 'node:crypto';

import {
  EventBatchResponse,
  PlaySession,
  SessionBatchResponse,
  type GameEvent,
  type OfflineSession,
} from '@sp/api-contract';
import { CHAPTER_EVENTS_PER_LICENCE, ROUTE_LIMITS } from '@sp/config';
import { playedMinutes, seriesProgress } from '@sp/db';
import { Value } from 'typebox/value';
import { beforeEach, describe, expect, it } from 'vitest';

import { errorCode, useGameApi, type TestDevice, type TestLicence } from './test-helpers';

const game = useGameApi();

const TEN = Date.parse('2027-03-01T10:00:00Z');
/** This many seconds after ten o'clock, by our clock. */
const at = (seconds: number) => new Date(TEN + seconds * 1000);
beforeEach(() => {
  game.clock.now = at(0);
});

const minutes = ({ entitlementId }: TestLicence) => playedMinutes(game.db.sql, entitlementId);

/** A game that starts a session, as the SDK does. */
async function start(from: TestDevice, session_id: string = randomUUID()): Promise<string> {
  const answer = await game.post(from, '/sessions', begin(session_id));
  expect(answer.statusCode).toBe(200);
  return session_id;
}
const begin = (session_id: string, started_at = game.clock.now.toISOString()) => ({
  session_id,
  version: '1.3.0',
  platform: 'windows',
  started_at,
});
const beat = (
  from: TestDevice,
  id: string,
  seq: number,
  {
    client_time = game.clock.now.toISOString(),
    ...options
  }: { client_time?: string; key?: string; at?: 0 | 1 } = {},
) => game.post(from, `/sessions/${id}/heartbeat`, { seq, client_time }, options);
const end = (from: TestDevice, id: string, client_time = game.clock.now.toISOString()) =>
  game.post(from, `/sessions/${id}/end`, { client_time });

describe('play sessions (plan 8.2, 8.5)', () => {
  it('start, beat every minute and end, and the licence was played for as many minutes', async () => {
    const owner = await game.licence();
    const pc = await game.device(owner);
    const id = randomUUID();
    const started = await game.post(pc, '/sessions', begin(id));
    expect(started.json()).toEqual({
      session_id: id,
      started_at: '2027-03-01T10:00:00.000Z',
      last_seq: 0,
      ended_at: null,
    });
    expect(await minutes(owner)).toBe(0);
    for (const seq of [1, 2, 3]) {
      game.clock.now = at(seq * 60);
      const beating = await beat(pc, id, seq);
      expect(beating.json()).toMatchObject({ last_seq: seq, ended_at: null });
      expect(Value.Check(PlaySession, beating.json())).toBe(true);
    }
    game.clock.now = at(200);
    const ended = await end(pc, id);
    expect(ended.json()).toEqual({
      session_id: id,
      started_at: '2027-03-01T10:00:00.000Z',
      last_seq: 3,
      ended_at: '2027-03-01T10:03:20.000Z',
    });
    expect(await minutes(owner)).toBe(3);
  });

  it('AT-28 counts the 30 minutes that two devices play at the same time once', async () => {
    const owner = await game.licence();
    const [pc, laptop] = [await game.device(owner), await game.device(owner)];
    // The PC from 10:00 to 10:45, the laptop from 10:15 to 11:00.
    const ids = [await start(pc), ''];
    for (let minute = 1; minute <= 60; minute += 1) {
      game.clock.now = at(minute * 60);
      if (minute <= 45) await beat(pc, ids[0] ?? '', minute);
      if (minute === 15) ids[1] = await start(laptop);
      // The laptop's heartbeats come at another second of the same minutes, to the other process.
      game.clock.now = at(minute * 60 + 20);
      if (minute > 15) await beat(laptop, ids[1] ?? '', minute - 15, { at: 1 });
    }
    const [each] = await game.db.sql<{ sum: number }[]>`
      SELECT sum((SELECT sum(upper(r) - lower(r)) FROM unnest(covered) AS r))::int AS sum
      FROM play_sessions WHERE entitlement_id = ${owner.entitlementId}
    `;
    expect(each?.sum).toBe(45 + 45);
    expect(await minutes(owner)).toBe(60);
  });

  it('AT-29 adds no minutes for heartbeats that are sent again', async () => {
    const owner = await game.licence();
    const pc = await game.device(owner);
    const id = await start(pc);
    const sent = [];
    for (const seq of [1, 2]) {
      game.clock.now = at(seq * 60);
      const beating = { key: `beat-${seq}`, client_time: game.clock.now.toISOString() };
      await beat(pc, id, seq, beating);
      sent.push({ seq, beating });
    }
    expect(await minutes(owner)).toBe(2);
    // The same again in later minutes: by the same name, by another and without one.
    let later = 180;
    for (const { seq, beating } of sent) {
      for (const name of [beating.key, `again-${seq}`, undefined]) {
        game.clock.now = at((later += 60));
        const { key: _, ...unnamed } = beating;
        const again = await beat(pc, id, seq, {
          ...unnamed,
          at: 1,
          ...(name ? { key: name } : {}),
        });
        expect(again.statusCode).toBe(200);
      }
    }
    expect(await minutes(owner)).toBe(2);
    // Two of the next one at the same moment, one to each process, are one minute.
    const twice = await Promise.all([beat(pc, id, 3), beat(pc, id, 3, { at: 1 })]);
    expect(twice.map((answer) => answer.json<PlaySession>().last_seq)).toEqual([3, 3]);
    expect(await minutes(owner)).toBe(3);
  });

  it('are known to the device that plays them, and to nobody else', async () => {
    const owner = await game.licence();
    const [pc, laptop] = [await game.device(owner), await game.device(owner)];
    const stranger = await game.device(await game.licence());
    const id = await start(pc);
    for (const other of [laptop, stranger]) {
      expect(errorCode(await beat(other, id, 1))).toBe('session_not_found');
      expect(errorCode(await end(other, id))).toBe('session_not_found');
      const taken = await game.post(other, '/sessions', begin(id));
      expect([taken.statusCode, errorCode(taken)]).toEqual([409, 'session_conflict']);
    }
    expect(await minutes(owner)).toBe(0);
    const unknown = await beat(pc, randomUUID(), 1);
    expect([unknown.statusCode, errorCode(unknown)]).toEqual([404, 'session_not_found']);
    expect(errorCode(await game.post(null, '/sessions', begin(randomUUID())))).toBe(
      'licence_required',
    );
  });

  it('end once: a new heartbeat needs a new session, and an old one or a second end changes nothing', async () => {
    const pc = await game.device(await game.licence());
    const id = await start(pc);
    // The answer was lost, and the game sends it again: the same session.
    expect((await game.post(pc, '/sessions', begin(id))).json()).toMatchObject({ last_seq: 0 });
    game.clock.now = at(60);
    await beat(pc, id, 1);
    const ended = await end(pc, id);
    game.clock.now = at(120);
    expect((await end(pc, id)).json()).toEqual(ended.json());
    expect((await beat(pc, id, 1)).json()).toEqual(ended.json());
    for (const refused of [await beat(pc, id, 2), await game.post(pc, '/sessions', begin(id))]) {
      expect([refused.statusCode, errorCode(refused)]).toEqual([409, 'session_conflict']);
    }
  });

  it('count by our clock, whatever the device thinks the time is', async () => {
    const owner = await game.licence();
    const pc = await game.device(owner);
    const answers = [];
    // A clock an hour ahead, one that a dead battery set back, and one that is three days behind.
    for (const told of ['2027-03-01T11:00:00Z', '0000-01-01T00:00:00Z', '2027-02-26T10:00:00Z']) {
      const id = randomUUID();
      const { started_at } = (
        await game.post(pc, '/sessions', begin(id, told))
      ).json<PlaySession>();
      const beating = { seq: 1, client_time: told };
      await game.post(pc, `/sessions/${id}/heartbeat`, beating);
      const { ended_at } = (await end(pc, id, told)).json<PlaySession>();
      answers.push([started_at, ended_at]);
    }
    const now = '2027-03-01T10:00:00.000Z';
    // An end is never before the last heartbeat. A start can be: the game may have been offline.
    expect(answers).toEqual([
      [now, now],
      [now, now],
      ['2027-02-26T10:00:00.000Z', now],
    ]);
    expect(await minutes(owner)).toBe(1);
  });

  it('may send a minute’s worth of requests each minute, and each device has its own', async () => {
    const owner = await game.licence();
    const [pc, laptop] = [await game.device(owner), await game.device(owner)];
    const id = await start(pc);
    const { limit } = ROUTE_LIMITS['play.session'].account;
    const codes = [];
    for (let seq = 1; seq <= limit; seq += 1) codes.push((await beat(pc, id, seq)).statusCode);
    expect(codes.slice(0, limit - 1)).toEqual(Array(limit - 1).fill(200));
    const refused = await beat(pc, id, limit + 1);
    expect(errorCode(refused)).toBe('rate_limited');
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    await start(laptop);
    // However many heartbeats come in one minute, they are one minute of play.
    expect(await minutes(owner)).toBe(1);
  });
});

describe('play sent after a time offline (plan 8.2, 8.5)', () => {
  /** A session played without a break, by the device's clock. */
  const offline = (from: string, to: string, session_id: string = randomUUID()): OfflineSession => {
    const [started_at, ended_at] = [`2027-03-0${from}:00Z`, `2027-03-0${to}:00Z`];
    const played = [{ from: started_at, to: ended_at }];
    return { session_id, version: '1.3.0', platform: 'windows', started_at, ended_at, played };
  };
  const send = (
    from: TestDevice,
    sessions: OfflineSession[],
    options?: { key?: string; at?: 0 | 1 },
  ) => game.post(from, '/sessions/batch', { sessions }, options);

  it('AT-29 adds its minutes once, whatever is sent again', async () => {
    const owner = await game.licence();
    const [pc, laptop] = [await game.device(owner), await game.device(owner)];
    // The game started online and lost its connection after two minutes.
    const id = await start(pc);
    for (const seq of [1, 2]) {
      game.clock.now = at(seq * 60);
      await beat(pc, id, seq);
    }
    game.clock.now = new Date('2027-03-02T09:00:00Z');
    const lost = offline('1T10:02', '1T10:30', id.toUpperCase());
    const batch = [lost, offline('1T20:00', '1T21:30')];
    const first = await send(pc, batch, { key: 'queue-1' });
    expect([first.statusCode, first.json()]).toEqual([
      200,
      {
        results: [
          { session_id: id, status: 'accepted', minutes_added: 28 },
          { session_id: batch[1]?.session_id, status: 'accepted', minutes_added: 90 },
        ],
      },
    ]);
    expect(Value.Check(SessionBatchResponse, first.json())).toBe(true);
    expect(await minutes(owner)).toBe(120);

    // The answer was lost. The same request gets it again, and any other finds nothing new.
    expect((await send(pc, batch, { key: 'queue-1', at: 1 })).body).toBe(first.body);
    for (const options of [{ key: 'queue-2' }, {}, { at: 1 } as const]) {
      const { results } = (await send(pc, batch, options)).json<SessionBatchResponse>();
      expect(results.map((result) => [result.status, result.minutes_added])).toEqual([
        ['accepted', 0],
        ['accepted', 0],
      ]);
    }
    // Somebody else played on the laptop for half of that time.
    const { results } = (
      await send(laptop, [offline('1T21:00', '1T22:00')])
    ).json<SessionBatchResponse>();
    expect(results[0]?.minutes_added).toBe(30);
    expect(await minutes(owner)).toBe(150);
  });

  it('AT-30 counts nothing outside the token’s time, nor what has not passed', async () => {
    const owner = await game.licence();
    // Its token starts at 10:00 on 1 March and is good for 30 days.
    const pc = await game.device(owner);
    game.clock.now = new Date('2027-03-01T12:00:00Z');
    const stranger = await game.device(await game.licence());
    const taken = await start(stranger);
    const answer = await send(pc, [
      offline('1T08:00', '1T10:15'),
      offline('1T07:00', '1T08:00'),
      offline('1T11:50', '1T13:00'),
      offline('1T11:00', '1T11:30', taken),
      { ...offline('1T11:00', '1T11:30'), ended_at: '2027-03-01T10:30:00Z' },
    ]);
    expect(answer.statusCode).toBe(200);
    const { results } = answer.json<SessionBatchResponse>();
    expect(results.map((result) => [result.status, result.minutes_added, result.reason])).toEqual([
      ['partial', 15, 'outside_licence'],
      ['rejected', 0, 'outside_licence'],
      ['partial', 10, 'in_future'],
      ['rejected', 0, 'id_conflict'],
      ['rejected', 0, 'invalid'],
    ]);
    expect(await minutes(owner)).toBe(25);
  });

  it('may be sent 30 times an hour by each device', async () => {
    const pc = await game.device(await game.licence());
    const { limit } = ROUTE_LIMITS['play.batch'].account;
    const codes = [];
    for (let i = 0; i < limit; i += 1) {
      codes.push((await send(pc, [offline('1T09:00', '1T09:10')])).statusCode);
    }
    expect(codes).toEqual(Array(limit).fill(200));
    expect(errorCode(await send(pc, [offline('1T09:00', '1T09:10')]))).toBe('rate_limited');
  });
});

describe('chapters and checkpoints (plan 8.2, T60)', () => {
  const chapter = (chapter_id: string, occurred_at = '2027-03-01T09:30:00Z'): GameEvent => ({
    event_id: randomUUID(),
    type: 'chapter',
    chapter_id,
    occurred_at,
  });
  const send = (from: TestDevice, events: GameEvent[], options?: { key?: string; at?: 0 | 1 }) =>
    game.post(from, '/events', { events }, options);
  const reached = async ({ entitlementId }: TestLicence) =>
    (await seriesProgress(game.db.sql, entitlementId)).map(({ chapterId }) => chapterId);

  it('are kept for a creator copy, each one once', async () => {
    const maya = await game.licence('creator');
    const [pc, laptop] = [await game.device(maya), await game.device(maya)];
    const [one, two] = [chapter('ch1'), chapter('ch2', '2027-03-01T09:45:00Z')];
    const first = await send(pc, [one, { ...two, event_id: two.event_id.toUpperCase() }]);
    expect([first.statusCode, first.json()]).toEqual([
      200,
      {
        results: [
          { event_id: one.event_id, status: 'accepted' },
          { event_id: two.event_id, status: 'accepted' },
        ],
      },
    ]);
    // The answer was lost, and the game sends them again beside a new one.
    const three = chapter('ch3', '2027-03-01T09:59:00Z');
    const again = await send(pc, [one, two, three], { at: 1 });
    expect(Value.Check(EventBatchResponse, again.json())).toBe(true);
    const statuses = again.json<EventBatchResponse>().results.map(({ status }) => status);
    expect(statuses).toEqual(['duplicate', 'duplicate', 'accepted']);
    // Her other computer is the same series.
    await send(laptop, [chapter('ch4', '2027-03-01T10:00:00Z')]);
    expect(await reached(maya)).toEqual(['ch1', 'ch2', 'ch3', 'ch4']);

    // Another creator's event with the same ID.
    const other = await game.licence('creator');
    const taken = await send(await game.device(other), [one]);
    expect(Value.Check(EventBatchResponse, taken.json())).toBe(true);
    expect(taken.json()).toEqual({
      results: [{ event_id: one.event_id, status: 'rejected', reason: 'id_conflict' }],
    });
    expect(await reached(other)).toEqual([]);
  });

  it.each(['purchase', 'review', 'playtest'] as const)(
    'are never kept for a %s copy (Game Licence 9.3)',
    async (kind) => {
      const owner = await game.licence(kind);
      const answer = await send(await game.device(owner), [chapter('ch1')]);
      expect([answer.statusCode, errorCode(answer)]).toEqual([403, 'wrong_licence_kind']);
      expect(await reached(owner)).toEqual([]);
    },
  );

  it('wait for a day once a licence has sent as many as it may, on whichever device', async () => {
    const maya = await game.licence('creator');
    const pc = await game.device(maya);
    const { limit, windowSeconds } = CHAPTER_EVENTS_PER_LICENCE;
    await game.db.sql`
      INSERT INTO game_events (event_id, entitlement_id, type, chapter_id, occurred_at, received_at)
      SELECT gen_random_uuid(), ${maya.entitlementId}, 'chapter', 'ch1', ${at(0)}, ${at(0)}
      FROM generate_series(1, ${limit - 1}::int)
    `;
    expect((await send(pc, [chapter('ch2')])).statusCode).toBe(200);
    game.clock.now = at(60);
    const another = await game.device(maya);
    const events = [chapter('ch3')];
    for (const device of [pc, another]) {
      const refused = await send(device, events);
      expect([refused.statusCode, errorCode(refused), refused.headers['retry-after']]).toEqual([
        ...[429, 'rate_limited', String(windowSeconds - 60)],
      ]);
    }
    game.clock.now = at(windowSeconds);
    const later = await game.device(maya);
    expect((await send(later, events)).json()).toMatchObject({ results: [{ status: 'accepted' }] });
  });

  it('may be sent 120 times an hour by each device', async () => {
    const pc = await game.device(await game.licence('creator'));
    const { limit } = ROUTE_LIMITS['play.events'].account;
    const codes = [];
    for (let i = 0; i < limit; i += 1) codes.push((await send(pc, [chapter('ch1')])).statusCode);
    expect(codes).toEqual(Array(limit).fill(200));
    expect(errorCode(await send(pc, [chapter('ch1')]))).toBe('rate_limited');
  });
});
