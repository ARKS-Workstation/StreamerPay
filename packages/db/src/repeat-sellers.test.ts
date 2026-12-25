import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { seedStreamer, type SeededStreamer } from './fixtures';
import { seedSale, seedTakenBack } from './money-fixtures';
import { recordRepeatSellers } from './repeat-sellers';
import { useMigratedDatabase } from './test-helpers';

const START = new Date('2027-03-01T18:00:00Z');
const day = (days: number) => new Date(START.getTime() + days * 86_400_000);

/** Who sells again (plan 11.7 S7, P32), from what the detector and the ledger put down, as the app. */
describe('a streamer who sells again', () => {
  const db = useMigratedDatabase();
  let sql: postgres.Sql;
  let made = 0;

  beforeAll(() => {
    sql = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(() => sql.end({ timeout: 5 }));

  const streamer = () => seedStreamer(db.sql, `again_${(made += 1)}`);
  const streams = async ({ creatorId }: SeededStreamer, ...days: number[]) => {
    for (const from of days) {
      await db.sql`
        INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id,
                             started_at, ended_at, evidence)
        VALUES (${creatorId}, 'twitch', '77', ${`again-${(made += 1)}`}, ${day(from)},
                ${day(from + 0.1)}, '{}')
      `;
    }
  };
  const publishes = ({ creatorId }: SeededStreamer, at: number, by = 'title') => db.sql`
    INSERT INTO videos (creator_id, platform, platform_video_id, platform_channel_id, published_at,
                        evidence)
    VALUES (${creatorId}, 'youtube', ${`again-${(made += 1)}`}, ${`UC${'a'.repeat(22)}`}, ${day(at)},
            ${db.sql.json({ seen: [{ by, at: day(at) }] })})
  `;
  const sells = ({ code }: SeededStreamer, at: number) => seedSale(db.sql, { code, at: day(at) });
  /** When each of them came to sell again, by what is put down on this day. */
  const again = async (them: readonly SeededStreamer[], on = 60) => {
    await recordRepeatSellers(sql, day(on));
    const rows = await db.sql<{ id: string; at: Date }[]>`
      SELECT subject_id AS id, occurred_at AS at FROM funnel_events
      WHERE event = 'creator.repeat_seller'
    `;
    const at = new Map(rows.map((row) => [row.id, (+row.at - +START) / 86_400_000]));
    return them.map(({ creatorId }) => at.get(creatorId) ?? null);
  };

  it('has a stream a week after the first that sold, and a sale within a week of it', async () => {
    const [maya, soon, late, alone] = [
      ...[await streamer(), await streamer(), await streamer(), await streamer()],
    ];
    if (!maya || !soon || !late || !alone) throw new Error('not made');
    // Her first stream sold nothing, so the second is the first that did, and the last one adds nothing.
    await streams(maya, 0, 10, 17, 24);
    for (const at of [16.9, 20, 21, 25]) await sells(maya, at);
    // Not a week between them, and a sale a week after the stream.
    await streams(soon, 0, 6.9);
    for (const at of [1, 7]) await sells(soon, at);
    await streams(late, 0, 10);
    for (const at of [1, 17]) await sells(late, at);
    // One stream that goes on selling is no second one.
    await streams(alone, 0);
    for (const at of [1, 2, 6, 12]) await sells(alone, at);
    expect(await again([maya, soon, late, alone])).toEqual([20, null, null, null]);
  });

  it('is found whichever is put down first, and once, however many look', async () => {
    const maya = await streamer();
    await publishes(maya, 0);
    await sells(maya, 0.5);
    await sells(maya, 8);
    expect(await again([maya], 9)).toEqual([null]);
    // Found a day after it was sold, and there is another by then.
    await publishes(maya, 7);
    const looks = await Promise.all([1, 2, 3].map(() => recordRepeatSellers(sql, day(9))));
    expect(looks.reduce((sum, count) => sum + count, 0)).toBe(1);
    await publishes(maya, 20);
    await sells(maya, 21);
    expect(await again([maya])).toEqual([8]);
    expect(await recordRepeatSellers(sql, day(60))).toBe(0);
  });

  it('counts no sale that was taken back, and no video that may be about something else', async () => {
    const [refunded, doubtful, planned] = [await streamer(), await streamer(), await streamer()];
    await streams(refunded, 0, 10);
    await sells(refunded, 1);
    await seedTakenBack(db.sql, await sells(refunded, 11), 'refund', day(12));
    await streams(doubtful, 0);
    await publishes(doubtful, 10, 'played');
    for (const at of [1, 11]) await sells(doubtful, at);
    await streams(planned, 0);
    await publishes(planned, 10);
    for (const at of [1, 11]) await sells(planned, at);
    expect(await again([refunded, doubtful, planned], 9)).toEqual([null, null, null]);
    expect(await again([refunded, doubtful, planned], 13)).toEqual([null, null, 11]);
    await sells(refunded, 12);
    expect(await again([refunded], 13)).toEqual([12]);
  });

  it('is not somebody whose recruit sells', async () => {
    const inviter = await streamer();
    made += 1;
    const recruit = await seedStreamer(db.sql, `again_${made}`, { invitedBy: inviter });
    await streams(inviter, 0, 10);
    for (const at of [1, 11]) await sells(recruit, at);
    await sells(inviter, 2);
    expect(await again([inviter])).toEqual([null]);
  });
});
