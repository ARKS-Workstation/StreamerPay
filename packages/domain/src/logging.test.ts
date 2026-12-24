import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { loadKeyrings } from './keys';
import { createLogger } from './logging';

// Built at run time, so secret scanners do not mistake this test value for a real key.
const fakeStripeKey = ['sk', 'test', '51abcdefgh'].join('_');

describe('log redaction (plan 3.6)', () => {
  it('keeps key material and credentials out of the logs', async () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(chunk.toString());
        done();
      },
    });
    const secrets = {
      IP_HASH_KEYS: `1:${randomBytes(32).toString('base64')}`,
      ACCOUNT_HASH_KEYS: `1:${randomBytes(32).toString('base64')}`,
      SEALING_KEYS: `1:${randomBytes(32).toString('base64')}`,
    };
    const keyrings = loadKeyrings(secrets);
    const log = createLogger({ level: 'info' }, sink);
    log.info({ env: secrets }, 'startup');
    log.info({ config: secrets, keyrings }, 'config');
    log.info(
      { req: { headers: { authorization: 'Bearer abc.def', cookie: 'sp_session=xyz' } } },
      'request',
    );
    log.info({ payout: { key: 'raw-key', token: 'raw-token', password: 'hunter2' } }, 'nested');
    log.info(secrets, 'top level');
    // Shapes no path list foresees: deeper nesting, arrays, errors, other header casings, URLs.
    log.info({ app: { deep: { env: secrets } } }, 'deep');
    log.info({ envs: [secrets] }, 'array');
    log.error({ err: Object.assign(new Error('boot failed'), { env: secrets }) }, 'error');
    log.info(
      {
        headers: {
          Authorization: 'Bearer abc.def',
          'x-api-key': 'raw-api-key',
          'set-cookie': 'sp_session=xyz',
        },
      },
      'outgoing',
    );
    log.info(
      {
        config: {
          DATABASE_URL: 'postgres://sp_app:s3cr3t-db-pass@db.internal:25060/sp',
          STRIPE_SECRET_KEY: fakeStripeKey,
        },
      },
      'config',
    );
    log.info({ request: { url: 'https://user:hunter3@example.test/' } }, 'url');
    log.info({ request: { url: `/unsubscribe?t=1.${'Q'.repeat(64)}` } }, 'unsubscribe');
    log.info({ request: { url: `/notify/confirm?t=${'N'.repeat(43)}` } }, 'notify');
    await new Promise((resolve) => setImmediate(resolve));
    const output = lines.join('');
    expect(lines).toHaveLength(13);
    for (const value of [
      ...Object.values(secrets).map((v) => v.slice(2)),
      'Bearer abc.def',
      'sp_session=xyz',
      'raw-key',
      'raw-token',
      'hunter2',
      'raw-api-key',
      's3cr3t-db-pass',
      fakeStripeKey,
      'hunter3',
      'Q'.repeat(64),
      'N'.repeat(43),
    ]) {
      expect(output).not.toContain(value);
    }
    expect(output).toContain('[redacted]');
  });
});
