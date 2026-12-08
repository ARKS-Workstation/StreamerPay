import { describe, expect, it } from 'vitest';

import { isUuidv7 } from './ids';
import { acceptRequestId, clientIp } from './requests';

describe('request IDs and client IPs (plan 3.6, 3.8)', () => {
  it('keeps a plausible incoming request ID and replaces anything else', () => {
    expect(acceptRequestId('req_01HZX4K9Q2')).toBe('req_01HZX4K9Q2');
    for (const bad of [
      null,
      undefined,
      '',
      'short',
      'has spaces in it',
      'line\nbreak-injection',
      'x'.repeat(129),
    ]) {
      expect(isUuidv7(acceptRequestId(bad))).toBe(true);
    }
  });

  it('reads the client IP only from the configured trusted header', () => {
    const headers = new Headers({
      'do-connecting-ip': '203.0.113.7',
      'x-forwarded-for': '198.51.100.1',
    });
    const get = (name: string) => headers.get(name);
    expect(clientIp(get, 'do-connecting-ip')).toBe('203.0.113.7');
    // Nothing configured: no IP, even though a client-settable header is present.
    expect(clientIp(get, undefined)).toBeNull();
    // A configured header that is absent or not an address gives no IP.
    expect(clientIp(get, 'x-real-ip')).toBeNull();
    expect(clientIp(() => 'not-an-ip', 'do-connecting-ip')).toBeNull();
  });

  it('takes the entry the trusted proxy appended, canonicalized', () => {
    expect(clientIp(() => '10.0.0.1, 198.51.100.23', 'x-forwarded-for')).toBe('198.51.100.23');
    expect(clientIp(() => '::ffff:203.0.113.9', 'do-connecting-ip')).toBe('203.0.113.9');
    expect(clientIp(() => '2001:DB8::1', 'do-connecting-ip')).toBe('2001:db8::1');
  });
});
