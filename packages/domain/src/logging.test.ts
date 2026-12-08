import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { loadKeyrings } from './keys.js';
import { createLogger } from './logging.js';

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
    await new Promise((resolve) => setImmediate(resolve));
    const output = lines.join('');
    expect(lines).toHaveLength(5);
    for (const value of [
      ...Object.values(secrets).map((v) => v.slice(2)),
      'Bearer abc.def',
      'sp_session=xyz',
      'raw-key',
      'raw-token',
      'hunter2',
    ]) {
      expect(output).not.toContain(value);
    }
    expect(output).toContain('[redacted]');
  });
});
