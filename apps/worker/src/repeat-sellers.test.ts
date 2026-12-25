import { migrate } from '@sp/db';
import { seedStreamer } from '@sp/db/fixtures';
import { seedSale } from '@sp/db/money-fixtures';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { JobContext } from './jobs';
import { repeatSellerJob } from './repeat-sellers';

/** The hourly look at who has sold again (plan 11.7 S7). Who that is, is tested in @sp/db. */
describe('the hourly look at repeat sellers', () => {
  const db = useTestDatabase();
  const NOW = new Date('2027-03-20T12:51:00Z');
  const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000);
  let app: postgres.Sql;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => app.end({ timeout: 5 }));

  it('puts them down once, and logs how many and not who', async () => {
    const { creatorId, code } = await seedStreamer(db.sql, 'sells_again');
    for (const [id, days] of [
      ['first', 15],
      ['second', 5],
    ] as const) {
      await db.sql`
        INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id,
                             started_at, ended_at, evidence)
        VALUES (${creatorId}, 'twitch', '77', ${id}, ${daysAgo(days)}, ${daysAgo(days - 0.1)}, '{}')
      `;
      await seedSale(db.sql, { code, at: daysAgo(days - 1) });
    }
    const lines: unknown[] = [];
    const context = { log: { info: (...line: unknown[]) => lines.push(line) } };
    const job = repeatSellerJob(app, () => NOW);
    for (let hour = 0; hour < 2; hour += 1) {
      await job.handler({}, context as unknown as JobContext);
    }
    expect(lines).toEqual([[{ sellers: 1 }, 'streamers sold again']]);
    const events = await db.sql`
      SELECT subject_id AS who, occurred_at AS at FROM funnel_events
      WHERE event = 'creator.repeat_seller'
    `;
    expect([...events]).toEqual([{ who: creatorId, at: daysAgo(4) }]);
  });
});
