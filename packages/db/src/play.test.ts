import { randomUUID } from 'node:crypto';

import { DATABASE_HOOK_TIMEOUT_MS } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  addPlayedMinute,
  endPlaySession,
  playedMinutes,
  startPlaySession,
  type Player,
  type PlayResult,
} from './play';
import { atOnce, useMigratedDatabase } from './test-helpers';

describe('playtime (plan 8.5, T60)', () => {
  const db = useMigratedDatabase();
  /** The api: the application role. */
  let sql: postgres.Sql;
  beforeAll(() => {
    sql = postgres(db.url, {
      prepare: false,
      max: 5,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => sql.end());

  /** Somebody's copy of the horror game, on one device. */
  async function player(): Promise<Player> {
    const email = `${randomUUID()}@player.test`;
    const [licence] = await db.sql<{ id: string }[]>`
      WITH person AS (
        INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id)
      INSERT INTO entitlements (user_id, game_id, kind)
      SELECT person.id, games.id, 'review' FROM person, games WHERE slug = 'horror'
      RETURNING id
    `;
    return { entitlementId: licence?.id ?? '', installId: randomUUID() };
  }

  const NOON = Date.parse('2027-03-01T12:00:00Z');
  const noon = (minutes = 0) => new Date(NOON + minutes * 60_000);
  const start = (who: Player, sessionId: string = randomUUID(), now = noon()) =>
    sql.begin((tx) =>
      startPlaySession(
        tx,
        who,
        { sessionId, version: '1.0.0', platform: 'windows', startedAt: now },
        now,
      ),
    );
  const beat = (who: Player, sessionId: string, seq: number, now = noon(seq)) =>
    sql.begin((tx) => addPlayedMinute(tx, who, { sessionId, seq }, now));
  const end = (who: Player, sessionId: string, now: Date) =>
    sql.begin((tx) => endPlaySession(tx, who, { sessionId, endedAt: now }, now));
  const holdSession = (id: string) => (tx: postgres.TransactionSql) =>
    tx`SELECT 1 FROM play_sessions WHERE session_id = ${id} FOR UPDATE`;
  const statuses = (results: PlayResult[]) => results.map(({ status }) => status).sort();

  it('is the length of the union of all sessions of a licence, and of no other', async () => {
    const [mine, other] = [await player(), await player()];
    expect(await playedMinutes(sql, mine.entitlementId)).toBe(0);
    // 12:01 to 12:05, then 12:04 to 12:06 on a second device, then a minute much later.
    const laptop = { ...mine, installId: randomUUID() };
    const played: [Player, number[]][] = [
      [mine, [1, 2, 3, 4]],
      [laptop, [4, 5]],
      [mine, [900]],
      [other, [1, 2, 3, 4, 5, 6, 7]],
    ];
    for (const [who, minutes] of played) {
      const id = randomUUID();
      await start(who, id);
      for (const [index, minute] of minutes.entries()) {
        await beat(who, id, index + 1, noon(minute));
      }
    }
    expect(await playedMinutes(sql, mine.entitlementId)).toBe(6);
    expect(await playedMinutes(sql, other.entitlementId)).toBe(7);
  });

  it('starts one session when the same start comes twice at once', async () => {
    const [who, id] = [await player(), randomUUID()];
    const results = await atOnce(
      db.sql,
      (tx) => tx`SELECT 1 FROM entitlements WHERE id = ${who.entitlementId} FOR UPDATE`,
      [() => start(who, id), () => start(who, id)],
    );
    expect(statuses(results)).toEqual(['ok', 'ok']);
    expect(results[0]).toEqual(results[1]);
  });

  it('takes one of two heartbeats with the same number that come at once', async () => {
    const [who, id] = [await player(), randomUUID()];
    await start(who, id);
    // One of them was held up for a minute, so together they could make two.
    const results = await atOnce(db.sql, holdSession(id), [
      () => beat(who, id, 1, noon(1)),
      () => beat(who, id, 1, noon(2)),
    ]);
    expect(statuses(results)).toEqual(['ok', 'ok']);
    expect(await playedMinutes(sql, who.entitlementId)).toBe(1);
  });

  it('has an end after every heartbeat that counts, whichever of the two comes first', async () => {
    const [who, id] = [await player(), randomUUID()];
    await start(who, id);
    const [beating, ending] = await atOnce(db.sql, holdSession(id), [
      () => beat(who, id, 1, noon(1)),
      () => end(who, id, noon(0.5)),
    ]);
    if (ending?.status !== 'ok' || !beating) throw new Error('the session did not end');
    const minutes = await playedMinutes(sql, who.entitlementId);
    expect([beating.status, minutes, ending.session.endedAt]).toEqual(
      beating.status === 'ok' ? ['ok', 1, noon(1)] : ['conflict', 0, noon(0.5)],
    );
  });
});
