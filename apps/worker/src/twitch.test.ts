import { Writable } from 'node:stream';

import type { Alerter } from '@sp/db';
import { createLogger } from '@sp/domain';
import type { PgBoss } from 'pg-boss';
import type postgres from 'postgres';
import { describe, expect, it } from 'vitest';

import { twitchJobs } from './twitch';

const FULL = {
  APP_ENV: 'staging',
  TWITCH_CLIENT_ID: 'clientid123456',
  TWITCH_CLIENT_SECRET: 'clientsecret123456',
  TWITCH_EVENTSUB_SECRET: 'eventsub-secret-for-a-test-000000',
} as const;

const jobsWith = (env: Parameters<typeof twitchJobs>[0]['env'], origin: string) => {
  const lines: string[] = [];
  const jobs = twitchJobs({
    env,
    origin,
    // None is used until a job runs.
    sql: undefined as unknown as postgres.Sql,
    boss: undefined as unknown as PgBoss,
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

describe('switching Twitch monitoring on (plan 10.1)', () => {
  it('runs with the application, the EventSub secret and an address Twitch can reach', () => {
    const { names, lines } = jobsWith(FULL, 'https://staging.example');
    expect(names).toEqual([
      'eventsub-reconcile',
      'eventsub-sync',
      'twitch-category-poll',
      'twitch-channel-refresh',
      'twitch-event',
      'twitch-event-prune',
      'twitch-followers',
      'twitch-tier',
    ]);
    expect(lines).toBe('');
  });

  it('is off without one of them, and says which', () => {
    const cases: [Parameters<typeof jobsWith>[0], string, string][] = [
      [{ APP_ENV: 'staging' }, 'https://staging.example', 'TWITCH_CLIENT_ID and'],
      [{ ...FULL, TWITCH_EVENTSUB_SECRET: undefined }, 'https://staging.example', 'EVENTSUB'],
      [FULL, 'http://localhost:3000', 'PUBLIC_ORIGIN'],
      [FULL, 'https://staging.example:8443', 'PUBLIC_ORIGIN'],
    ];
    for (const [env, origin, missing] of cases) {
      const { names, lines } = jobsWith(env, origin);
      expect(names).toEqual([]);
      expect(lines).toContain(missing);
      expect(lines).not.toContain(FULL.TWITCH_EVENTSUB_SECRET);
    }
  });

  it('stops a production worker that Twitch could not deliver to', () => {
    expect(() => jobsWith({ ...FULL, APP_ENV: 'production' }, 'https://sp.example:8443')).toThrow(
      /port 443/,
    );
  });
});
