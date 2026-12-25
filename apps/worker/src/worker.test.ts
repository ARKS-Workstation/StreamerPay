import { Writable } from 'node:stream';

import { migrate, pgBossPolicy } from '@sp/db';
import { acceptRequestId, createLogger } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { freeCopiesJob } from './free-copies';
import { heartbeatJob } from './heartbeat';
import { defineBatchJob, defineJob, enqueue, registerJobs, type JobContext } from './jobs';
import {
  deviceCodePruneJob,
  idempotencyPruneJob,
  rateLimitPruneJob,
  refreshTokenPruneJob,
  sessionPruneJob,
  signInCodePruneJob,
} from './maintenance';
import { createBoss, stopGracefully } from './queue';

const waitFor = async (check: () => boolean, timeoutMs = 15_000) => {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

describe('worker (plan 3.1, 3.3, 3.8)', () => {
  const db = useTestDatabase();
  let boss: PgBoss;
  const lines: string[] = [];
  const log = createLogger(
    { level: 'info', base: { service: 'worker' } },
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(chunk.toString());
        done();
      },
    }),
  );

  beforeAll(async () => {
    await migrate(db.url);
    // As the application role, as in production.
    boss = createBoss(db.url, { pgOptions: '-c role=sp_app' });
    await boss.start();
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await boss.stop({ graceful: false });
  });

  it('runs a queued job with the request ID of whatever queued it', async () => {
    const seen: JobContext[] = [];
    const job = defineJob<{ orderId: string }>({
      name: 'test-request-id',
      retryLimit: 0,
      retryDelaySeconds: 1,
      handler: async (payload, context) => {
        expect(payload).toEqual({ orderId: 'ord_1' });
        seen.push(context);
      },
    });
    await registerJobs(boss, [job as never], log, { pollingIntervalSeconds: 0.5 });
    await enqueue(boss, job, { orderId: 'ord_1' }, 'req_from_web_01');
    await waitFor(() => seen.length === 1);
    expect(seen[0]?.requestId).toBe('req_from_web_01');
    await waitFor(() => lines.some((line) => line.includes('"msg":"job finished"')));
    const logged = lines.map((line) => JSON.parse(line) as { requestId?: string; job?: string });
    expect(
      logged.some((line) => line.requestId === 'req_from_web_01' && line.job === 'test-request-id'),
    ).toBe(true);
  }, 30_000);

  it('retries a failing job with growing delays', async () => {
    const attempts: number[] = [];
    const job = defineJob<Record<string, never>>({
      name: 'test-backoff',
      retryLimit: 2,
      retryDelaySeconds: 1,
      handler: async () => {
        attempts.push(Date.now());
        if (attempts.length < 3) throw new Error('not yet');
      },
    });
    await registerJobs(boss, [job as never], log, { pollingIntervalSeconds: 0.5 });
    const queue = await boss.getQueue('test-backoff');
    expect(queue).toMatchObject({ retryLimit: 2, retryDelay: 1, retryBackoff: true });
    await enqueue(boss, job, {}, 'req_backoff_01');
    await waitFor(() => attempts.length === 3, 25_000);
    const [first, second, third] = attempts as [number, number, number];
    expect(second - first).toBeGreaterThanOrEqual(900);
    expect(third - second).toBeGreaterThan(second - first);
  }, 40_000);

  it('takes several jobs together where that is asked for, and tries only what failed again', async () => {
    const runs: { jobs: string[]; at: number }[] = [];
    const job = defineBatchJob<{ n: number }>({
      name: 'test-together',
      ...{ retryLimit: 1, retryDelaySeconds: 1, size: 3, everySeconds: 5 },
      handler: async (jobs) => {
        const seen = jobs.map(({ payload, context }) => `${payload.n}, try ${context.retryCount}`);
        // The queue gives those of one run in no order.
        runs.push({ jobs: seen.sort(), at: Date.now() });
        return jobs.map(({ payload, context }) =>
          payload.n === 2 && context.retryCount === 0 ? new Error('not this one') : null,
        );
      },
    });
    await boss.createQueue(job.name, pgBossPolicy(job));
    for (const n of [1, 2, 3, 4, 5]) await enqueue(boss, job, { n }, `req_together_0${n}`);
    await registerJobs(boss, [job as never], log);
    await waitFor(() => runs.length === 3, 25_000);
    expect(runs.map(({ jobs }) => jobs)).toEqual([
      ['1, try 0', '2, try 0', '3, try 0'],
      ['4, try 0', '5, try 0'],
      ['2, try 1'],
    ]);
    // More were waiting, so the second run did not.
    expect((runs[1]?.at ?? 0) - (runs[0]?.at ?? 0)).toBeLessThan(3_000);
    const failed = lines.filter((line) => line.includes('not this one'));
    expect(failed.map((line) => (JSON.parse(line) as { requestId: string }).requestId)).toEqual([
      'req_together_02',
    ]);
    // One alone fails as any other job does.
    const alone = { retryCount: 0 } as JobContext;
    await expect(job.handler({ n: 2 }, alone)).rejects.toThrow('not this one');
  }, 40_000);

  it('writes a heartbeat and schedules it every minute', async () => {
    const sql = db.sql;
    const heartbeat = heartbeatJob(sql, 'worker-test');
    await heartbeat.handler({}, {} as JobContext);
    const [row] = await sql<{ age: number }[]>`
      SELECT extract(epoch FROM now() - beat_at)::int AS age FROM worker_heartbeats WHERE worker = 'worker-test'
    `;
    expect(row?.age).toBeLessThan(5);
    await registerJobs(boss, [heartbeat as never], log, { pollingIntervalSeconds: 0.5 });
    const schedules = await boss.getSchedules();
    const scheduled = schedules.find((schedule) => schedule.name === 'heartbeat');
    expect(scheduled).toMatchObject({ cron: '* * * * *' });
    // Each run logs the schedule's own stable request ID, not a random one.
    const requestId = (scheduled?.data as { requestId?: string } | undefined)?.requestId;
    expect(requestId).toBe('schedule.heartbeat');
    expect(acceptRequestId(requestId)).toBe('schedule.heartbeat');
  }, 30_000);

  it('prunes old rate-limit windows hourly', async () => {
    await db.sql`
      INSERT INTO rate_limit_hits (bucket, window_start, count)
      VALUES (${`visit.log:ip:${'b'.repeat(64)}`}, now() - interval '3 days', 1)
    `;
    const prune = rateLimitPruneJob(db.sql);
    expect(prune.cron).toBe('17 * * * *');
    await prune.handler({}, { log } as unknown as JobContext);
    const [row] = await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM rate_limit_hits`;
    expect(row?.n).toBe(0);
  });

  it('prunes answers kept for repeated game requests after a day, hourly', async () => {
    await db.sql`
      INSERT INTO api_idempotency (scope, key, request_hash, created_at)
      VALUES ('game:sendEvents:test', 'yesterday', 'h', now() - interval '25 hours'),
             ('game:sendEvents:test', 'today', 'h', now() - interval '23 hours')
    `;
    const prune = idempotencyPruneJob(db.sql);
    expect(prune.cron).toBe('37 * * * *');
    await prune.handler({}, { log } as unknown as JobContext);
    const left = await db.sql<{ key: string }[]>`SELECT key FROM api_idempotency`;
    expect(left.map((row) => row.key)).toEqual(['today']);
  });

  it('prunes sign-in codes before they are a day old (Privacy Policy 8.1), hourly', async () => {
    await db.sql`
      INSERT INTO sign_in_codes (id, email, email_normalized, code_hash, created_at)
      SELECT gen_random_uuid(), name || '@example.com', name || '@example.com', repeat('c', 64),
             now() - age
      FROM (VALUES ('old', interval '23 hours'), ('new', interval '21 hours')) AS code (name, age)
    `;
    const prune = signInCodePruneJob(db.sql);
    expect(prune.cron).toBe('47 * * * *');
    await prune.handler({}, { log } as unknown as JobContext);
    const left = await db.sql<{ email: string }[]>`SELECT email FROM sign_in_codes`;
    expect(left.map((row) => row.email)).toEqual(['new@example.com']);
  });

  it('prunes activation codes a day after they expired (plan 8.2), hourly', async () => {
    const code = (userCode: string, hours: number) => db.sql`
      INSERT INTO device_codes (user_code, device_code_hash, game_id, install_id, platform,
                                device_name, created_at, expires_at)
      SELECT ${userCode}, ${userCode.toLowerCase().charCodeAt(0).toString(16).repeat(32)}, id,
             gen_random_uuid(), 'windows', 'PC', now() - ${`${hours + 1} hours`}::interval,
             now() - ${`${hours} hours`}::interval
      FROM games WHERE slug = 'horror'
    `;
    await code('BBBBBBBB', 25);
    await code('CCCCCCCC', 23);
    const prune = deviceCodePruneJob(db.sql);
    expect(prune.cron).toBe('57 * * * *');
    await prune.handler({}, { log } as unknown as JobContext);
    const left = await db.sql<{ user_code: string }[]>`SELECT user_code FROM device_codes`;
    expect(left.map((row) => row.user_code)).toEqual(['CCCCCCCC']);
  });

  it('prunes refresh tokens once they have expired (plan 8.3), daily', async () => {
    const [device] = await db.sql<{ id: string }[]>`
      WITH person AS (
        INSERT INTO users (email, email_normalized)
        VALUES ('refresh@example.test', 'refresh@example.test') RETURNING id
      ), licence AS (
        INSERT INTO entitlements (user_id, game_id, kind)
        SELECT person.id, games.id, 'review' FROM person, games WHERE slug = 'horror'
        RETURNING id, user_id, game_id
      )
      INSERT INTO devices (entitlement_id, user_id, game_id, install_id, platform, device_name)
      SELECT id, user_id, game_id, gen_random_uuid(), 'windows', 'PC' FROM licence RETURNING id
    `;
    await db.sql`
      INSERT INTO refresh_tokens (id, token_hash, device_id, issued_at, expires_at)
      SELECT gen_random_uuid(), repeat(letter, 64), ${device?.id ?? ''},
             now() + ends - interval '365 days', now() + ends
      FROM (VALUES ('a', interval '-1 minute'), ('b', interval '1 minute')) AS token (letter, ends)
    `;
    const prune = refreshTokenPruneJob(db.sql);
    expect(prune.cron).toBe('33 4 * * *');
    await prune.handler({}, { log } as unknown as JobContext);
    const left = await db.sql<{ token_hash: string }[]>`SELECT token_hash FROM refresh_tokens`;
    expect(left.map((row) => row.token_hash)).toEqual(['b'.repeat(64)]);
  });

  it('gives creators their copies of the games, and says how many (plan 4.1)', async () => {
    await db.sql`
      WITH person AS (
        INSERT INTO users (email, email_normalized)
        VALUES ('copies@example.test', 'copies@example.test') RETURNING id
      ), agreed AS (
        INSERT INTO terms_acceptances (user_id, document, version)
        SELECT id, 'creator', '1.0' FROM person
      ), creator AS (
        INSERT INTO creators (user_id, handle, tier)
        SELECT id, 'copies', 'full' FROM person RETURNING id
      )
      INSERT INTO channels (creator_id, platform, platform_channel_id, verified_via)
      SELECT id, 'twitch', '4417', 'oauth' FROM creator
    `;
    const job = freeCopiesJob(db.sql);
    expect(job.cron).toBe('2-59/5 * * * *');
    const said: unknown[] = [];
    const context = { log: { info: (line: unknown) => said.push(line) } } as unknown as JobContext;
    await job.handler({}, context);
    await job.handler({}, context);
    const none = { creator: 0, playtest: 0 };
    expect(said).toEqual([
      { playtestsEnded: [], given: { creator: 3, playtest: 0 }, ended: none },
      { playtestsEnded: [], given: none, ended: none },
    ]);
  });

  it('prunes sessions that ended more than 30 days ago, daily', async () => {
    const [user] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized)
      VALUES ('pruned@example.test', 'pruned@example.test') RETURNING id
    `;
    await db.sql`
      INSERT INTO sessions (token_hash, user_id, method, created_at, last_seen_at, idle_expires_at,
                            absolute_expires_at)
      VALUES (${'c'.repeat(64)}, ${user?.id ?? ''}, 'email_code', now() - interval '60 days',
              now() - interval '60 days', now() - interval '40 days', now() - interval '30 days'),
             (${'d'.repeat(64)}, ${user?.id ?? ''}, 'email_code', now(), now(),
              now() + interval '1 day', now() + interval '2 days')
    `;
    const prune = sessionPruneJob(db.sql);
    expect(prune.cron).toBe('43 3 * * *');
    await prune.handler({}, { log } as unknown as JobContext);
    const left = await db.sql<{ token_hash: string }[]>`SELECT token_hash FROM sessions`;
    expect(left.map((row) => row.token_hash)).toEqual(['d'.repeat(64)]);
  });

  it('lets a running job finish before it stops', async () => {
    const second = createBoss(db.url, { pgOptions: '-c role=sp_app' });
    await second.start();
    let started = false;
    let finished = false;
    const job = defineJob<Record<string, never>>({
      name: 'test-graceful',
      retryLimit: 0,
      retryDelaySeconds: 1,
      handler: async () => {
        started = true;
        await new Promise((resolve) => setTimeout(resolve, 1000));
        finished = true;
      },
    });
    await registerJobs(second, [job as never], log, { pollingIntervalSeconds: 0.5 });
    await enqueue(second, job, {}, 'req_graceful_1');
    await waitFor(() => started);
    await stopGracefully(second, 10_000);
    expect(finished).toBe(true);
  }, 30_000);
});
