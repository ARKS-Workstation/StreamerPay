import { Writable } from 'node:stream';

import { createLogger } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { asApp, useMigratedDatabase } from './test-helpers';
import { youTubeMeter, youTubeUsage } from './youtube-quota';

/** 10:00 in California. */
const NOW = new Date('2026-12-24T18:00:00Z');
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);

describe('what we use of YouTube’s quota (plan 10.2, migration 0056)', () => {
  const db = useMigratedDatabase();
  let sql: postgres.Sql;
  let now: Date;
  const lines: string[] = [];
  const log = createLogger(
    { level: 'info' },
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(chunk.toString());
        done();
      },
    }),
  );

  beforeAll(() => {
    sql = postgres(db.url, {
      max: 8,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });
  beforeEach(async () => {
    await db.sql`DELETE FROM youtube_quota`;
    now = NOW;
    lines.length = 0;
  });
  const meter = (most?: number) =>
    youTubeMeter(sql, { log, clock: () => now, ...(most === undefined ? {} : { most }) });

  it('is counted by YouTube’s day, and logged call by call', async () => {
    const { spend } = meter();
    expect(await spend('videos.list', 1)).toBe(true);
    expect(await spend('playlistItems.list', 1)).toBe(true);
    expect(await youTubeUsage(sql, NOW)).toEqual({ day: '2026-12-24', units: 2, refused: false });
    const logged = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(logged).toMatchObject([
      { call: 'videos.list', units: 1, today: 1, msg: 'YouTube quota' },
      { call: 'playlistItems.list', units: 1, today: 2 },
    ]);
    // Midnight in California.
    now = new Date('2026-12-25T08:00:00Z');
    await spend('channels.list', 1);
    expect(await youTubeUsage(sql, now)).toEqual({ day: '2026-12-25', units: 1, refused: false });
    expect(await youTubeUsage(sql, NOW)).toMatchObject({ units: 2 });
  });

  it('is never counted wrong, nor spent beyond our share, by many calls at once', async () => {
    const { spend } = meter(25);
    const made = await Promise.all(Array.from({ length: 40 }, () => spend('videos.list', 1)));
    expect(made.filter(Boolean)).toHaveLength(25);
    expect(await youTubeUsage(sql, NOW)).toMatchObject({ units: 25 });
    // What is left is for those who are signing up.
    expect(await meter().spend('channels.list', 1)).toBe(true);
    expect(await youTubeUsage(sql, NOW)).toMatchObject({ units: 26 });
  });

  it('is left alone for an hour when YouTube says that it is used up, except for sign-ups', async () => {
    const ours = meter(9_000);
    await ours.spend('videos.list', 1);
    await ours.refused();
    expect(await youTubeUsage(sql, now)).toMatchObject({ units: 1, refused: true });
    now = minutes(59);
    expect(await ours.spend('videos.list', 1)).toBe(false);
    expect(await meter().spend('channels.list', 1)).toBe(true);
    now = minutes(60);
    expect(await ours.spend('videos.list', 1)).toBe(true);
    expect(await youTubeUsage(sql, now)).toMatchObject({ units: 3, refused: true });
    expect(await youTubeUsage(sql, minutes(121))).toMatchObject({ refused: false });
  });

  it('starts a day with a refusal when that is the first thing it hears', async () => {
    await meter(9_000).refused();
    expect(await youTubeUsage(sql, now)).toEqual({ day: '2026-12-24', units: 0, refused: true });
  });

  it('never keeps a sign-up from its call when it cannot count', async () => {
    const broken = postgres('postgres://nobody@127.0.0.1:1/none', { max: 1, connect_timeout: 1 });
    const options = { log, clock: () => now };
    expect(await youTubeMeter(broken, options).spend('channels.list', 1)).toBe(true);
    await youTubeMeter(broken, options).refused();
    await expect(
      youTubeMeter(broken, { ...options, most: 9 }).spend('videos.list', 1),
    ).rejects.toThrow();
    await broken.end({ timeout: 1 });
    expect(lines.join('')).toContain('could not count a YouTube call');
  });

  it('cannot be written off by the application', async () => {
    await meter().spend('videos.list', 1);
    for (const statement of [
      'DELETE FROM youtube_quota',
      `UPDATE youtube_quota SET day = '2026-12-01'`,
    ]) {
      await expect(asApp(db.sql, (tx) => tx.unsafe(statement))).rejects.toThrow(
        /permission denied/,
      );
    }
  });
});
