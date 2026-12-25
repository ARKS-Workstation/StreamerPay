import { Writable } from 'node:stream';

import { migrate, recordVideo, refreshChannel, watchYouTubeChannel, type VideoFacts } from '@sp/db';
import { createLogger } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { JobContext } from './jobs';
import { tablesHolding } from './replay';
import { PERIODS, removeExpired, retentionJob, type Period } from './retention';

const NOW = new Date('2026-12-24T04:53:00Z');
const days = (n: number) => new Date(NOW.getTime() + n * 86_400_000);
const MINUTE = 1 / 1440;

/** How long things are kept (plan 10.2, 10.6, P20), as the application role with a fake clock. */
describe('the retention job', () => {
  const db = useTestDatabase();
  let sql: postgres.Sql;
  let creatorId: string;
  let codeId: string;

  beforeAll(async () => {
    await migrate(db.url);
    sql = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    await db.sql`UPDATE games SET stream_names = ARRAY['NightShift'] WHERE slug = 'horror'`;
    const [creator] = await db.sql<{ id: string }[]>`
      WITH u AS (
        INSERT INTO users (email, email_normalized) VALUES ('kept@example.test', 'kept@example.test')
        RETURNING id
      )
      INSERT INTO creators (user_id, handle) SELECT id, 'kept' FROM u RETURNING id
    `;
    creatorId = creator?.id ?? '';
    const [code] = await db.sql<{ id: string }[]>`
      INSERT INTO creator_codes (code, creator_id, is_primary) VALUES ('KEPT', ${creatorId}, true)
      RETURNING id
    `;
    codeId = code?.id ?? '';
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });
  beforeEach(async () => {
    await db.sql`TRUNCATE visits, visit_totals`;
  });

  const visits = (at: Date, times = 1) => sql`
    INSERT INTO visits (code_id, tracking_tag, occurred_at, ip_hmac, key_version, browser_family)
    SELECT ${codeId}, 'video-12', ${at}, repeat('5c', 32), 1, 'firefox'
    FROM generate_series(1, ${times})
  `;
  const run = async (at = NOW, options: Parameters<typeof retentionJob>[1] = {}) => {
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
    const signal = new AbortController().signal;
    const context = { log, signal } as unknown as JobContext;
    await retentionJob(sql, { clock: () => at, ...options }).handler({}, context);
    return lines.join('');
  };

  it('deletes visits after 90 days, keeps how many there were, and names nobody', async () => {
    await visits(days(-90 - MINUTE), 3);
    await visits(days(-90 + MINUTE), 2);
    const log = await run();
    expect(log).toContain('"visits":3');
    expect(log).not.toMatch(/KEPT|video-12|5c5c|firefox/);
    const left = await db.sql`SELECT occurred_at AS at FROM visits`;
    expect(left.map(({ at }) => at as Date)).toEqual([days(-90 + MINUTE), days(-90 + MINUTE)]);
    const totals = await db.sql`
      SELECT code_id, tracking_tag, game_id, day::text, visits FROM visit_totals
    `;
    expect([...totals]).toEqual([
      {
        ...{ code_id: codeId, tracking_tag: 'video-12', game_id: null },
        ...{ day: '2026-09-25', visits: 3 },
      },
    ]);
    // Nothing is left of who they were.
    await run(days(1));
    expect(await tablesHolding(db.sql, ['5c5c5c5c5c', 'firefox'])).toEqual([]);
    const [all] = await db.sql`SELECT sum(visits)::int AS n FROM visit_counts`;
    expect(all).toEqual({ n: 5 });
  });

  it('deletes crash reports 90 days after they came', async () => {
    const reported = (at: Date) => sql`
      INSERT INTO crash_reports (game_id, install_id, version, platform, signature_hash,
                                 log_object_key, created_at)
      SELECT id, 'c0ffee00-0000-4000-8000-000000000001', '1.0.0', 'windows', repeat('5c', 32),
             'horror/5c5c5c.log', ${at}
      FROM games WHERE slug = 'horror'
    `;
    await reported(days(-90 - MINUTE));
    await reported(days(-90 + MINUTE));
    const log = await run();
    expect(log).toContain('"crash reports":1');
    expect(log).not.toMatch(/c0ffee|5c5c/);
    const left = await db.sql`SELECT created_at AS at FROM crash_reports`;
    expect(left.map(({ at }) => at as Date)).toEqual([days(-90 + MINUTE)]);
    await run(days(1));
    expect(await tablesHolding(db.sql, ['c0ffee00-', '5c5c5c'])).toEqual([]);
  });

  it('keeps nothing of a channel that YouTube has not told us of within 30 days', async () => {
    const channelId = 'UCretentionJ0b7Q4w9ZxTmL';
    const words = [channelId, 'Mossy and the Rooks', 'yt3.ggpht.com/mossy', 'k3ptTooLong'];
    await sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, verified_via, verified_at)
      VALUES (${creatorId}, 'youtube', ${channelId}, 'description_code', ${days(-60)})
    `;
    await sql.begin((tx) => watchYouTubeChannel(tx, { creatorId, channelId, now: days(-60) }));
    const face = { displayName: 'Mossy and the Rooks', avatarUrl: 'https://yt3.ggpht.com/mossy' };
    await refreshChannel(sql, { channelId, ...face }, days(-28 + MINUTE));
    const video: VideoFacts = {
      ...{ id: 'k3ptTooLong', channelId, title: 'NightShift', description: '', tags: [] },
      ...{ publishedAt: days(-61), durationSeconds: null, isPublic: true },
      ...{ broadcast: 'live', scheduledStartAt: null, startedAt: days(-40), endedAt: null },
    };
    await recordVideo(sql, video, days(-28 + MINUTE));
    expect(await tablesHolding(db.sql, words)).toHaveLength(4);

    // The next run is a day away, and may fail: it goes two days early.
    const log = await run();
    expect(log).toContain('"YouTube channels":0,"YouTube videos":0');
    const after = await run(days(1));
    expect(after).toContain('"YouTube channels":1');
    expect(after).not.toMatch(/UCret|Mossy|k3pt/);
    // All that is left is the request to the hub to stop, which goes with the hub's answer.
    expect(await tablesHolding(db.sql, words)).toEqual(['public.websub_subscriptions']);
    const [kept] = await db.sql`SELECT wanted FROM websub_subscriptions`;
    expect(kept).toEqual({ wanted: false });
    const [account] = await db.sql`
      SELECT c.status, cc.code FROM creators c JOIN creator_codes cc ON cc.creator_id = c.id
    `;
    expect(account).toEqual({ status: 'active', code: 'KEPT' });
  });

  it('works through a great deal of one thing without keeping the others waiting', async () => {
    const turns: string[] = [];
    /** A period with this much to delete. */
    const holding = (what: string, amount: number): Period => {
      let left = amount;
      return {
        ...{ what, days: 10 },
        remove: async (_sql, { before, now, limit }) => {
          expect([before, now]).toEqual([days(-10), NOW]);
          const count = Math.min(left, limit);
          left -= count;
          turns.push(`${what} ${count}`);
          return Promise.resolve(count);
        },
      };
    };
    const periods = [holding('a', 25), holding('b', 5), holding('c', 10)];
    expect(await removeExpired(sql, { periods, clock: () => NOW, batch: 10 })).toEqual({
      ...{ removed: { a: 25, b: 5, c: 10 }, failures: [] },
    });
    expect(turns).toEqual(['a 10', 'b 5', 'c 10', 'a 10', 'c 0', 'a 5']);

    // With no time left, or when the worker stops, nothing more is begun.
    const late = [holding('d', 5)];
    const stopped = AbortSignal.abort();
    for (const stop of [{ budgetMs: 0 }, { signal: stopped }]) {
      expect((await removeExpired(sql, { periods: late, ...stop })).removed).toEqual({ d: 0 });
    }
    expect(turns).toHaveLength(6);
  });

  it('goes on when one of them fails, and says at the end what was kept too long', async () => {
    await visits(days(-100));
    const broken: Period = {
      ...{ what: 'old hats', days: 7 },
      remove: () => Promise.reject(new Error('no such table')),
    };
    const failed = await run(NOW, { periods: [broken, ...PERIODS] }).catch(
      (error: unknown) => error,
    );
    expect(failed).toBeInstanceOf(AggregateError);
    const [error] = (failed as AggregateError).errors as Error[];
    expect(error?.message).toBe('old hats are kept for longer than 7 days');
    expect((error?.cause as Error).message).toBe('no such table');
    const [row] = await db.sql`SELECT count(*)::int AS n FROM visits`;
    expect(row).toEqual({ n: 0 });
  });
});
