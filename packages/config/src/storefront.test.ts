import { describe, expect, it } from 'vitest';

import {
  assetsEnvironmentSchema,
  founderCallEnvironmentSchema,
  loadEnvironment,
  PRICE_TAX_BEHAVIOR,
} from './index';

/** The storefront's settings: how prices treat tax (O6) and where game pictures come from. */
describe('storefront settings', () => {
  it('adds sales tax at checkout until O6 is answered', () => {
    expect(PRICE_TAX_BEHAVIOR).toBe('exclusive');
  });

  it('takes the assets bucket’s origin, or none', () => {
    const load = (env: Record<string, string>) =>
      loadEnvironment(assetsEnvironmentSchema, env).ASSETS_ORIGIN;
    expect(load({ APP_ENV: 'production' })).toBeUndefined();
    expect(load({ APP_ENV: 'production', ASSETS_ORIGIN: 'https://cdn.example.com' })).toBe(
      'https://cdn.example.com',
    );
    expect(load({ APP_ENV: 'development', ASSETS_ORIGIN: 'http://localhost:3154' })).toBe(
      'http://localhost:3154',
    );
    for (const [env, bad] of [
      ['production', 'http://cdn.example.com'],
      ['staging', 'http://cdn.example.com'],
      ['production', 'https://cdn.example.com/'],
      ['production', 'https://cdn.example.com/games'],
      ['development', 'cdn.example.com'],
      ['development', 'javascript:alert(1)'],
    ] as const) {
      expect(() => load({ APP_ENV: env, ASSETS_ORIGIN: bad }), bad).toThrow(/ASSETS_ORIGIN/);
    }
  });

  it('takes the page where a call with a founder is booked, or none', () => {
    const load = (env: Record<string, string>) =>
      loadEnvironment(founderCallEnvironmentSchema, env).FOUNDER_CALL_URL;
    expect(load({})).toBeUndefined();
    expect(load({ FOUNDER_CALL_URL: '' })).toBeUndefined();
    const page = 'https://calls.example.com/founder/15-min?month=2027-02';
    expect(load({ FOUNDER_CALL_URL: page })).toBe(page);
    for (const bad of [
      ...['http://calls.example.com/founder', 'calls.example.com/founder'],
      ...['javascript:alert(1)', 'mailto:founder@example.com', 'https://localhost/founder'],
    ]) {
      expect(() => load({ FOUNDER_CALL_URL: bad }), bad).toThrow(/FOUNDER_CALL_URL/);
    }
  });
});
