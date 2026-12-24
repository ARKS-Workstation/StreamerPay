import { describe, expect, it } from 'vitest';

import { EnvironmentError, isTurnstileTestKey, loadEnvironment } from './environment';
import { turnstileEnvironmentSchema } from './index';

describe('Turnstile settings (plan 3.10)', () => {
  const problems = (env: Record<string, string>): string[] => {
    try {
      loadEnvironment(turnstileEnvironmentSchema, env);
      return [];
    } catch (error) {
      if (error instanceof EnvironmentError) return error.problems;
      throw error;
    }
  };
  const site = { TURNSTILE_SITE_KEY: '0x4AAAAAAAExampleSiteKey' };
  const secret = { TURNSTILE_SECRET_KEY: '0x4AAAAAAAExampleSecretKey0000000' };
  /** Cloudflare's published keys: an invisible widget that passes, and its secret. */
  const test = {
    TURNSTILE_SITE_KEY: '1x00000000000000000000BB',
    TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
  };

  it('are optional outside production, where a stand-in and the test keys may answer', () => {
    expect(problems({ APP_ENV: 'development' })).toEqual([]);
    expect(problems({ APP_ENV: 'staging', ...test })).toEqual([]);
    expect(
      problems({
        APP_ENV: 'development',
        ...site,
        ...secret,
        TURNSTILE_ORIGIN: 'http://localhost:3154',
      }),
    ).toEqual([]);
  });

  it('come together, and look like Turnstile’s', () => {
    expect(problems({ APP_ENV: 'development', ...site })).toEqual([
      'TURNSTILE_SECRET_KEY is missing',
    ]);
    expect(problems({ APP_ENV: 'development', ...secret })).toEqual([
      'TURNSTILE_SITE_KEY is missing',
    ]);
    // The error names the variable and never its value.
    const swapped = problems({ APP_ENV: 'development', ...site, TURNSTILE_SECRET_KEY: 'hunter2' });
    expect(swapped).toEqual(['TURNSTILE_SECRET_KEY is malformed: a Turnstile secret key']);
  });

  it('are required in production, where only Cloudflare itself and real keys will do', () => {
    expect(problems({ APP_ENV: 'production' })).toEqual(['TURNSTILE_SITE_KEY is missing']);
    expect(problems({ APP_ENV: 'production', ...site, ...secret })).toEqual([]);
    expect(problems({ APP_ENV: 'production', ...test })).toHaveLength(2);
    expect(
      problems({
        APP_ENV: 'production',
        ...site,
        ...secret,
        TURNSTILE_ORIGIN: 'http://localhost:3154',
      }),
    ).toEqual(['TURNSTILE_ORIGIN is malformed: not allowed in production']);
  });

  it('knows every published test key, and no real one', () => {
    for (const key of [
      '1x00000000000000000000AA',
      '2x00000000000000000000BB',
      '3x00000000000000000000FF',
      '3x0000000000000000000000000000000AA',
    ]) {
      expect(isTurnstileTestKey(key), key).toBe(true);
    }
    expect(isTurnstileTestKey(site.TURNSTILE_SITE_KEY)).toBe(false);
  });
});
