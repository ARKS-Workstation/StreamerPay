import { randomUUID } from 'node:crypto';

import { DATABASE_HOOK_TIMEOUT_MS } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { recordChapters, seriesProgress, type ChapterEvent } from './chapters';
import { atOnce, useMigratedDatabase } from './test-helpers';

const at = (time: string) => new Date(`2027-03-${time}Z`);
/** The server's clock. */
const NOW = at('20T12:00:00');

const reached = (chapterId: string, occurredAt = NOW, change = {}): ChapterEvent => ({
  eventId: randomUUID(),
  type: 'chapter',
  chapterId,
  occurredAt,
  ...change,
});

describe('chapters and checkpoints (plan 8.2, T60)', () => {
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

  /** A creator's copy of the horror game. */
  async function copy(): Promise<string> {
    const email = `${randomUUID()}@creator.test`;
    const [licence] = await db.sql<{ id: string }[]>`
      WITH person AS (
        INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id)
      INSERT INTO entitlements (user_id, game_id, kind)
      SELECT person.id, games.id, 'creator' FROM person, games WHERE slug = 'horror'
      RETURNING id
    `;
    return licence?.id ?? '';
  }
  const send = (licence: string, events: ChapterEvent[], now = NOW) =>
    sql.begin((tx) => recordChapters(tx, licence, events, now));
  const progress = async (licence: string) =>
    (await seriesProgress(sql, licence)).map(({ type, chapterId }) => `${type} ${chapterId}`);

  it('shows how far a series has come: what was reached, when first and when last', async () => {
    const [maya, other] = [await copy(), await copy()];
    await send(other, [reached('ch9')]);
    expect(await seriesProgress(sql, maya)).toEqual([]);

    // Sent after an evening offline, in whatever order the game kept them.
    await send(maya, [
      reached('ch2', at('19T20:30:00')),
      reached('ch1', at('19T19:00:00')),
      reached('ch2', at('19T20:10:00'), { type: 'checkpoint' }),
    ]);
    // She plays the first one again a day later, and gets further.
    await send(maya, [reached('ch1', at('20T10:00:00')), reached('ch3', at('20T11:00:00'))]);
    expect(await seriesProgress(sql, maya)).toEqual([
      {
        type: 'chapter',
        chapterId: 'ch1',
        firstReachedAt: at('19T19:00:00'),
        lastReachedAt: at('20T10:00:00'),
      },
      {
        type: 'checkpoint',
        chapterId: 'ch2',
        firstReachedAt: at('19T20:10:00'),
        lastReachedAt: at('19T20:10:00'),
      },
      {
        type: 'chapter',
        chapterId: 'ch2',
        firstReachedAt: at('19T20:30:00'),
        lastReachedAt: at('19T20:30:00'),
      },
      {
        type: 'chapter',
        chapterId: 'ch3',
        firstReachedAt: at('20T11:00:00'),
        lastReachedAt: at('20T11:00:00'),
      },
    ]);
  });

  it('counts an event once, whatever it says the second time', async () => {
    const [maya, other] = [await copy(), await copy()];
    const [first, second] = [reached('ch1'), reached('ch2')];
    // Once more in the same batch, and once more in the next.
    const twice = { ...first, chapterId: 'ch8' };
    expect(await send(maya, [first, twice])).toEqual(['accepted', 'duplicate']);
    const later = { ...first, chapterId: 'ch9' };
    expect(await send(maya, [later, second])).toEqual(['duplicate', 'accepted']);
    expect(await progress(maya)).toEqual(['chapter ch1', 'chapter ch2']);

    // The ID of somebody else's event says nothing about this licence, however often it is sent.
    const [mine, theirs] = [reached('ch5'), { ...first, chapterId: 'ch5' }];
    const answers = ['id_conflict', 'accepted', 'id_conflict'];
    expect(await send(other, [theirs, mine, theirs])).toEqual(answers);
    expect(await progress(other)).toEqual(['chapter ch5']);
    expect(await progress(maya)).toEqual(['chapter ch1', 'chapter ch2']);
  });

  it('takes a time that cannot be right as now', async () => {
    const maya = await copy();
    const told = [
      ['right', at('19T12:00:00'), at('19T12:00:00')],
      [
        'as old as the queue may be',
        new Date('2027-02-18T12:00:00Z'),
        new Date('2027-02-18T12:00:00Z'),
      ],
      ['older', new Date('2027-02-18T11:59:59Z'), NOW],
      ['ahead', new Date(NOW.getTime() + 1), NOW],
      ['year 0', new Date('0000-01-01T00:00:00Z'), NOW],
      ['year 9999', new Date('9999-12-31T23:59:59Z'), NOW],
    ] as const;
    const events = told.map(([, occurredAt], i) => reached(`ch${i}`, occurredAt));
    expect(await send(maya, events)).toEqual(told.map(() => 'accepted'));
    const kept = new Map(
      (await seriesProgress(sql, maya)).map((one) => [one.chapterId, one.firstReachedAt]),
    );
    expect(told.map(([name], i) => [name, kept.get(`ch${i}`)])).toEqual(
      told.map(([name, , expected]) => [name, expected]),
    );
  });

  it('keeps each event once when two batches with the same ones come at the same moment', async () => {
    const maya = await copy();
    const batch = Array.from({ length: 500 }, (_, i) => reached(`ch${i}`));
    // The other way round, so that each would wait for the other if they went by their own order.
    const answers = await atOnce(db.sql, (tx) => tx`LOCK TABLE game_events IN SHARE MODE`, [
      () => send(maya, batch),
      () => send(maya, [...batch].reverse()),
    ]);
    const all = answers.flat();
    expect(all.filter((answer) => answer === 'accepted')).toHaveLength(500);
    expect(all.filter((answer) => answer === 'duplicate')).toHaveLength(500);
    expect(await seriesProgress(sql, maya)).toHaveLength(500);
  });
});
