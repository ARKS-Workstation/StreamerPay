import { Writable } from 'node:stream';

import type { Alerter, TransactionalQueue } from '@sp/db';
import { createLogger } from '@sp/domain';
import type { PgBoss } from 'pg-boss';
import type postgres from 'postgres';
import { describe, expect, it } from 'vitest';

import { youTubeJobs } from './youtube';

const FULL = {
  APP_ENV: 'staging',
  YOUTUBE_API_KEY: 'youtube-key-000000000000',
  YOUTUBE_WEBSUB_SECRET: 'websub-secret-for-a-test-0000000',
} as const;

const jobsWith = (env: Parameters<typeof youTubeJobs>[0]['env'], origin: string) => {
  const lines: string[] = [];
  const jobs = youTubeJobs({
    env,
    origin,
    ourHosts: ['staging.example'],
    // None is used until a job runs.
    sql: undefined as unknown as postgres.Sql,
    boss: undefined as unknown as PgBoss,
    queue: undefined as unknown as TransactionalQueue,
    alerter: undefined as unknown as Alerter,
    log: createLogger(
      { level: 'warn' },
      new Writable({
        write(chunk: Buffer, _encoding, done) {
          lines.push(chunk.toString());
          done();
        },
      }),
    ),
  });
  return { names: jobs.map((job) => job.name).sort(), lines: lines.join('') };
};

describe('switching YouTube monitoring on (plan 10.2)', () => {
  it('runs with the API key, the hub’s secret and an address it can reach', () => {
    const { names, lines } = jobsWith(FULL, 'https://staging.example');
    expect(names).toEqual([
      ...['websub-sync', 'youtube-link-check', 'youtube-live-check', 'youtube-notice'],
      ...['youtube-notice-prune', 'youtube-refresh', 'youtube-tier', 'youtube-upload-poll'],
    ]);
    expect(lines).toBe('');
  });

  it('is off without one of them, and says which', () => {
    const cases: [Parameters<typeof jobsWith>[0], string, string][] = [
      [{ ...FULL, YOUTUBE_API_KEY: undefined }, 'https://staging.example', 'YOUTUBE_API_KEY'],
      [{ ...FULL, YOUTUBE_WEBSUB_SECRET: undefined }, 'https://staging.example', 'WEBSUB_SECRET'],
      [FULL, 'http://localhost:3000', 'PUBLIC_ORIGIN'],
    ];
    for (const [env, origin, missing] of cases) {
      const { names, lines } = jobsWith(env, origin);
      expect(names).toEqual([]);
      expect(lines).toContain(missing);
      expect(lines).not.toContain(FULL.YOUTUBE_WEBSUB_SECRET);
      expect(lines).not.toContain(FULL.YOUTUBE_API_KEY);
    }
  });
});
