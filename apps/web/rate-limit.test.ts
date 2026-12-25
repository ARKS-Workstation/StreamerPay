import { randomBytes } from 'node:crypto';

import { createRateLimiter, migrate } from '@sp/db';
import { parseKeyring, rateLimitHash } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import { beforeAll, describe, expect, it } from 'vitest';

import { withRateLimit } from './lib/rate-limit';

describe('rate limits on web route handlers (plan 3.10)', () => {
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
    const POST = withRateLimit('email_code.address', async () => Response.json({ sent: true }), {
      limiter: createRateLimiter(db.sql, (scope, value) => rateLimitHash(keyring, scope, value)),
      env: { TRUSTED_PROXY_HEADER: 'do-connecting-ip' },
      account: async (request) => ((await request.clone().json()) as { email: string }).email,
    });
    const send = (email: string, ip = '203.0.113.7') =>
      POST(
        new Request('https://streamerpay.example/api/email-code', {
          method: 'POST',
          body: JSON.stringify({ email }),
          headers: { 'do-connecting-ip': ip, 'x-request-id': 'req_web_rl_01' },
        }),
        {},
      );
    // Five codes per address per 15 minutes, whichever addresses share an IP.
    for (let i = 0; i < 5; i += 1) expect((await send('viewer@example.test')).status).toBe(200);
    const refused = await send('viewer@example.test');
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await refused.json()).toEqual({
      error: {
        code: 'rate_limited',
        message: 'Too many requests. Please try again later.',
        requestId: 'req_web_rl_01',
      },
    });
    expect((await send('other@example.test')).status).toBe(200);
  });
});
