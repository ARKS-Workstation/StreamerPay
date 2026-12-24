import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { seedCreator, useMigratedDatabase } from './test-helpers';
import { forgetYouTubeChannel, watchYouTubeChannel } from './websub';
import { delayUploadPolls, dueUploadPolls, recordUploadPolls } from './youtube-polls';

const NOW = new Date('2026-12-24T18:00:00Z');
const hours = (n: number) => new Date(NOW.getTime() + n * 3_600_000);

describe('the daily look at each channel’s uploads (plan 10.2, migration 0056)', () => {
  const db = useMigratedDatabase();
  let sql: postgres.Sql;
  let made = 0;

  beforeAll(() => {
    sql = postgres(db.url, {
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });
  beforeEach(async () => {
    await db.sql`DELETE FROM websub_subscriptions`;
  });

  const watch = async (now = NOW) => {
    made += 1;
    const { creatorId } = await seedCreator(db.sql, `polls_${made}`);
    const channelId = `UC${String(made).padStart(22, 'p')}`;
    await sql.begin((tx) => watchYouTubeChannel(tx, { creatorId, channelId, now }));
    return { creatorId, channelId };
  };
  const due = (now: Date, limit = 9) => dueUploadPolls(sql, { now, limit });

  it('is due as soon as a channel is watched, and then once a day', async () => {
    const { channelId } = await watch();
    expect(await due(hours(-0.1))).toEqual([]);
    expect(await due(NOW)).toEqual([{ channelId, polledAt: null }]);
    await recordUploadPolls(sql, { channelIds: [channelId], at: hours(1) });
    expect(await due(hours(24.9))).toEqual([]);
    expect(await due(hours(25))).toEqual([{ channelId, polledAt: hours(1) }]);
  });

  it('comes again in an hour when YouTube did not answer, back to the last look that worked', async () => {
    const { channelId } = await watch();
    await recordUploadPolls(sql, { channelIds: [channelId], at: NOW });
    await delayUploadPolls(sql, { channelIds: [channelId], at: hours(24) });
    expect(await due(hours(24.9))).toEqual([]);
    expect(await due(hours(25))).toEqual([{ channelId, polledAt: NOW }]);
  });

  it('takes those that have waited longest first', async () => {
    const [late, latest, first] = [await watch(hours(2)), await watch(hours(3)), await watch()];
    expect((await due(hours(4), 2)).map(({ channelId }) => channelId)).toEqual([
      first.channelId,
      late.channelId,
    ]);
    expect(await due(hours(4))).toHaveLength(3);
    expect((await due(hours(4)))[2]?.channelId).toBe(latest.channelId);
  });

  it('passes over a channel that has left, or whose account is closed, and starts afresh', async () => {
    const [left, closed] = [await watch(), await watch()];
    await recordUploadPolls(sql, { channelIds: [left.channelId], at: NOW });
    const { channelId } = left;
    await sql.begin((tx) => forgetYouTubeChannel(tx, { channelId, now: NOW }));
    await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${closed.creatorId}`;
    expect(await due(hours(100))).toEqual([]);
    await sql.begin((tx) => watchYouTubeChannel(tx, { ...left, now: hours(1) }));
    expect(await due(hours(1))).toEqual([{ channelId, polledAt: null }]);
  });
});
