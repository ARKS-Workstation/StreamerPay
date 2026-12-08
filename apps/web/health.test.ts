import { migrate, WORKER_STALE_SECONDS, workerHeartbeatAge } from '@sp/db';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { workerHealthHandler } from './lib/health';

const request = () => new Request('https://streamerpay.example/healthz/worker');

describe('/healthz/worker: the worker heartbeat for the uptime check (plan 3.8)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 2,
      connection: { role: 'sp_app' },
      onnotice: () => undefined,
    });
  }, DATABASE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });

  const beat = (secondsAgo: number) => db.sql`
    INSERT INTO worker_heartbeats (worker, beat_at)
    VALUES ('worker', now() - make_interval(secs => ${secondsAgo}))
    ON CONFLICT (worker) DO UPDATE SET beat_at = EXCLUDED.beat_at
  `;
  const answer = async (read: () => Promise<number | null>) => {
    const response = await workerHealthHandler(read)(request());
    return {
      code: response.status,
      body: await response.json(),
      cache: response.headers.get('cache-control'),
    };
  };

  it('is down before the worker has ever beaten', async () => {
    expect(await workerHeartbeatAge(app)).toBeNull();
    expect(await answer(() => workerHeartbeatAge(app))).toEqual({
      code: 503,
      body: { status: 'stale' },
      cache: 'no-store',
    });
  });

  it('is up while the last beat is recent, read as the app role', async () => {
    await beat(70);
    expect(await workerHeartbeatAge(app)).toBe(70);
    expect(await answer(() => workerHeartbeatAge(app))).toEqual({
      code: 200,
      body: { status: 'ok' },
      cache: 'no-store',
    });
  });

  it('is down once the beat is three minutes old', async () => {
    await beat(WORKER_STALE_SECONDS - 1);
    expect((await answer(() => workerHeartbeatAge(app))).code).toBe(200);
    await beat(WORKER_STALE_SECONDS);
    expect(await answer(() => workerHeartbeatAge(app))).toEqual({
      code: 503,
      body: { status: 'stale' },
      cache: 'no-store',
    });
  });

  it('is down when the database cannot be read', async () => {
    expect(await answer(() => Promise.reject(new Error('connection refused')))).toEqual({
      code: 503,
      body: { status: 'unavailable' },
      cache: 'no-store',
    });
  });

  it('reuses an answer for five seconds, so a public URL cannot drive a query per request', async () => {
    let now = 0;
    let reads = 0;
    const handler = workerHealthHandler(
      async () => {
        reads += 1;
        return 10;
      },
      () => now,
    );
    await handler(request());
    now = 4_999;
    await handler(request());
    expect(reads).toBe(1);
    now = 5_000;
    await handler(request());
    expect(reads).toBe(2);
  });
});
