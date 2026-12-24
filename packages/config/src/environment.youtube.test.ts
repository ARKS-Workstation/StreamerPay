import { describe, expect, it } from 'vitest';

import {
  youTubeEnvironmentSchema,
  youTubeMonitoringEnvironmentSchema,
  youTubeWebhookEnvironmentSchema,
} from './environment';

describe('YouTube settings (plan 9.1, 10.2, M1a.43)', () => {
  const works = (env: Record<string, string>) => youTubeEnvironmentSchema.safeParse(env).success;
  const key = { YOUTUBE_API_KEY: 'youtube-key-000000000000' };

  it('are optional outside production, where a stand-in may answer', () => {
    expect(works({ APP_ENV: 'development' })).toBe(true);
    expect(works({ APP_ENV: 'staging', ...key, YOUTUBE_API_ORIGIN: 'http://localhost:3152' })).toBe(
      true,
    );
    expect(works({ APP_ENV: 'development', YOUTUBE_API_KEY: 'too short' })).toBe(false);
  });

  it('need the key in production, and only YouTube itself answers there', () => {
    expect(works({ APP_ENV: 'production' })).toBe(false);
    expect(works({ APP_ENV: 'production', ...key })).toBe(true);
    expect(
      works({ APP_ENV: 'production', ...key, YOUTUBE_API_ORIGIN: 'http://localhost:3152' }),
    ).toBe(false);
  });
});

describe('YouTube monitoring settings (plan 10.2, 3.6)', () => {
  const key = { YOUTUBE_API_KEY: 'youtube-key-000000000000' };
  const secret = { YOUTUBE_WEBSUB_SECRET: 'websub-secret-for-a-test-0000000' };
  const missing = (
    schema: typeof youTubeWebhookEnvironmentSchema | typeof youTubeMonitoringEnvironmentSchema,
    env: Record<string, string>,
  ) => {
    const { success, error } = schema.safeParse(env);
    return success ? [] : error.issues.map(({ path }) => path.join('.')).sort();
  };

  it('are both needed in production, by the api only the secret', () => {
    const production = { APP_ENV: 'production' };
    expect(missing(youTubeWebhookEnvironmentSchema, production)).toEqual(['YOUTUBE_WEBSUB_SECRET']);
    expect(missing(youTubeWebhookEnvironmentSchema, { ...production, ...secret })).toEqual([]);
    expect(missing(youTubeMonitoringEnvironmentSchema, production)).toEqual([
      'YOUTUBE_API_KEY',
      'YOUTUBE_WEBSUB_SECRET',
    ]);
    const whole = { ...production, ...key, ...secret };
    expect(missing(youTubeMonitoringEnvironmentSchema, whole)).toEqual([]);
    // Adding the secret loses none of the key's own rules.
    const standIn = { ...whole, YOUTUBE_API_ORIGIN: 'http://localhost:3152' };
    expect(missing(youTubeMonitoringEnvironmentSchema, standIn)).toEqual(['YOUTUBE_API_ORIGIN']);
  });

  it('may each be left out elsewhere, where monitoring is then off', () => {
    for (const APP_ENV of ['development', 'test', 'staging']) {
      for (const part of [{}, key, secret]) {
        expect(missing(youTubeMonitoringEnvironmentSchema, { APP_ENV, ...part })).toEqual([]);
      }
      expect(missing(youTubeWebhookEnvironmentSchema, { APP_ENV })).toEqual([]);
    }
  });

  it('take no secret that could be guessed, or that WebSub cannot carry', () => {
    for (const value of ['short', 'x'.repeat(31), 'x'.repeat(101), `${'x'.repeat(40)} y`]) {
      const env = { APP_ENV: 'staging', YOUTUBE_WEBSUB_SECRET: value };
      expect(missing(youTubeWebhookEnvironmentSchema, env)).toEqual(['YOUTUBE_WEBSUB_SECRET']);
    }
  });
});
