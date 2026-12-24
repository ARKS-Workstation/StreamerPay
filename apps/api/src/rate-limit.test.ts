import { randomBytes } from 'node:crypto';

import { ROUTE_LIMITS } from '@sp/config';
import { createRateLimiter, migrate } from '@sp/db';
import { parseKeyring, rateLimitHash } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { beforeAll, describe, expect, it } from 'vitest';

import { rateLimited } from './rate-limit';
import { buildServer } from './server';

describe('rate limits on the api (plan 3.10)', () => {
  const db = useTestDatabase();

  beforeAll(async () => {
    await migrate(db.url);
  }, DATABASE_HOOK_TIMEOUT_MS);

  it('answers a public POST over its limit with 429 and Retry-After (M0 exit)', async () => {
    const keyring = parseKeyring(
      `1:${randomBytes(32).toString('base64')}`,
      { min: 32, max: 64 },
      'IP_HASH_KEYS',
    );
    const app = buildServer({
      trustedProxyHeader: 'do-connecting-ip',
      rateLimiter: createRateLimiter(db.sql, (scope, value) =>
        rateLimitHash(keyring, scope, value),
      ),
      routes: (scope) => {
        scope.post('/t/crash', { preHandler: rateLimited('crash.upload') }, async () => ({
          ok: true,
        }));
      },
    });
    const send = (ip: string) =>
      app.inject({
        method: 'POST',
        url: '/t/crash',
        payload: { report: 'it stopped' },
        headers: { 'do-connecting-ip': ip, 'sec-fetch-site': 'same-origin' },
      });
    for (let i = 0; i < ROUTE_LIMITS['crash.upload'].ip.limit; i += 1) {
      expect((await send('203.0.113.7')).statusCode).toBe(200);
    }
    const refused = await send('203.0.113.7');
    expect(refused.statusCode).toBe(429);
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    expect(refused.json().error).toMatchObject({ code: 'rate_limited' });
    expect((await send('203.0.113.8')).statusCode).toBe(200);
    await app.close();
  });
});
