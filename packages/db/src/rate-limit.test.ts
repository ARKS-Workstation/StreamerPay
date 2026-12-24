import { randomBytes } from 'node:crypto';

import { parseKeyring, rateLimitHash } from '@sp/domain';
import { describe, expect, it } from 'vitest';

import { createRateLimiter, pruneRateLimitHits } from './rate-limit';
import { useMigratedDatabase } from './test-helpers';

describe('the shared rate limiter (plan 3.10)', () => {
  const db = useMigratedDatabase();
  const keyring = parseKeyring(
    `1:${randomBytes(32).toString('base64')}`,
    { min: 32, max: 64 },
    'IP_HASH_KEYS',
  );
  const limiter = () =>
    createRateLimiter(db.sql, (scope, value) => rateLimitHash(keyring, scope, value));
  const at = (iso: string) => new Date(iso);

  it('refuses a request over the limit until the window ends, and says how long to wait', async () => {
    const rl = limiter();
    for (let i = 0; i < 20; i += 1) {
      expect(
        await rl.check('notify_me.counted', { ip: '203.0.113.7' }, at('2027-01-01T10:15:00Z')),
      ).toEqual({ allowed: true });
    }
    expect(
      await rl.check('notify_me.counted', { ip: '203.0.113.7' }, at('2027-01-01T10:20:00Z')),
    ).toEqual({
      allowed: false,
      retryAfterSeconds: 2400,
    });
    // Another address, or the next window, is not affected.
    expect(
      await rl.check('notify_me.counted', { ip: '203.0.113.8' }, at('2027-01-01T10:20:00Z')),
    ).toEqual({
      allowed: true,
    });
    expect(
      await rl.check('notify_me.counted', { ip: '203.0.113.7' }, at('2027-01-01T11:00:00Z')),
    ).toEqual({
      allowed: true,
    });
  });

  it('counts every address in one IPv6 /64 as one client', async () => {
    const rl = limiter();
    const when = at('2027-01-02T10:15:00Z');
    // A host rotating through its own /64 gets the same 20 a fresh address would.
    for (let i = 1; i <= 20; i += 1) {
      expect(
        await rl.check('notify_me.counted', { ip: `2001:db8:7:7::${i.toString(16)}` }, when),
      ).toEqual({
        allowed: true,
      });
    }
    expect(await rl.check('notify_me.counted', { ip: '2001:db8:7:7:ffff::1' }, when)).toMatchObject(
      {
        allowed: false,
      },
    );
    // The next /64 is another client.
    expect(await rl.check('notify_me.counted', { ip: '2001:db8:7:8::1' }, when)).toEqual({
      allowed: true,
    });
  });

  it('limits per account as well as per IP, and the stricter one wins', async () => {
    const rl = limiter();
    const now = at('2027-01-02T10:00:01Z');
    // Ten from as many addresses; the eleventh is over the account's limit, not the address's.
    const check = (i: number) =>
      rl.check('device_code.create', { ip: `198.51.100.${i}`, account: 'install:abc' }, now);
    for (let i = 1; i <= 10; i += 1) expect(await check(i)).toEqual({ allowed: true });
    expect(await check(11)).toEqual({ allowed: false, retryAfterSeconds: 899 });
  });

  it('counts concurrent requests atomically', async () => {
    const rl = limiter();
    const now = at('2027-01-03T10:00:00Z');
    const results = await Promise.all(
      Array.from({ length: 25 }, () => rl.check('notify_me.counted', { ip: '192.0.2.10' }, now)),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(20);
  });

  it('stores only keyed hashes, and counts requests without a client IP together', async () => {
    const rl = limiter();
    await rl.check('visit.log', { ip: '192.0.2.55' }, at('2027-01-04T10:00:00Z'));
    await rl.check('visit.log', { ip: null }, at('2027-01-04T10:00:00Z'));
    const rows = await db.sql<
      { bucket: string }[]
    >`SELECT bucket FROM rate_limit_hits WHERE bucket LIKE 'visit.log:%'`;
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.bucket).join(' ')).not.toContain('192.0.2.55');
    expect(rows.every((r) => /^visit\.log:ip:[0-9a-f]{64}$/.test(r.bucket))).toBe(true);
  });

  it('prunes windows older than a day', async () => {
    await db.sql`INSERT INTO rate_limit_hits (bucket, window_start, count) VALUES (${`visit.log:ip:${'a'.repeat(64)}`}, now() - interval '2 days', 3)`;
    expect(await pruneRateLimitHits(db.sql)).toBeGreaterThanOrEqual(1);
  });
});
