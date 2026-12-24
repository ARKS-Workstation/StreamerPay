import { describe, expect, it } from 'vitest';

import { youTubeEnvironmentSchema } from './environment';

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
