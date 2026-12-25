import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  canonicalBankAccount,
  canonicalIban,
  canonicalIp,
  generateKeyEntry,
  hashAccount,
  hashIp,
  ipHashCandidates,
  ipMatches,
  KeyError,
  loadKeyrings,
  open,
  parseKeyring,
  rateLimitHash,
  rateLimitIpBucket,
  seal,
} from './keys';

const key = () => randomBytes(32).toString('base64');
const hmac = { min: 32, max: 64 };

describe('keyed hashes and sealing (plan 3.6, 7.4, 10.6)', () => {
  describe('keys come only from the environment', () => {
    it('reads versioned keyrings and makes the highest version current', () => {
      const keys = loadKeyrings({
        IP_HASH_KEYS: `1:${key()},2:${key()}`,
        ACCOUNT_HASH_KEYS: `1:${key()}`,
        SEALING_KEYS: `3:${key()}`,
      });
      expect(keys.ipHash.current).toBe(2);
      expect(keys.ipHash.versions).toEqual([2, 1]);
      expect(keys.sealing.current).toBe(3);
    });

    it('refuses missing, malformed, duplicate and short keys, naming the variable but never the value', () => {
      const secret = key();
      expect(() =>
        loadKeyrings({ ACCOUNT_HASH_KEYS: `1:${secret}`, SEALING_KEYS: `1:${secret}` }),
      ).toThrow(/IP_HASH_KEYS is not set/);
      for (const [value, message] of [
        [`x:${secret}`, /not <version>:<base64 key>/],
        [`0:${secret}`, /outside 1-32767/],
        [`1:${secret},1:${key()}`, /lists version 1 twice/],
        [`1:${Buffer.alloc(16).toString('base64')}`, /at least 32 bytes/],
      ] as const) {
        let error: unknown;
        try {
          parseKeyring(value, hmac, 'IP_HASH_KEYS');
        } catch (caught) {
          error = caught;
        }
        expect(error).toBeInstanceOf(KeyError);
        expect(String(error)).toMatch(message);
        expect(String(error)).not.toContain(secret);
      }
      expect(() =>
        parseKeyring(`1:${Buffer.alloc(32).toString('base64')}`, hmac, 'IP_HASH_KEYS'),
      ).toThrow(/is not a random key/);
      expect(() =>
        parseKeyring(
          `1:${Buffer.alloc(48).toString('base64')}`,
          { min: 32, max: 32 },
          'SEALING_KEYS',
        ),
      ).toThrow(/must be 32 bytes/);
    });

    it('never prints a key, however the keyring is logged', () => {
      const secret = key();
      const ring = parseKeyring(`1:${secret}`, hmac, 'IP_HASH_KEYS');
      for (const text of [JSON.stringify({ ring }), inspect(ring), String(ring), `${ring}`]) {
        expect(text).not.toContain(secret);
        expect(text).not.toContain(Buffer.from(secret, 'base64').toString('hex'));
      }
      expect(generateKeyEntry(7)).toMatch(/^7:[A-Za-z0-9+/]{43}=$/);
    });
  });

  describe('IP and account hashes', () => {
    it('canonicalizes addresses so one address always hashes the same', () => {
      expect(canonicalIp(' 203.0.113.7 ')).toBe('203.0.113.7');
      expect(canonicalIp('2001:DB8:0:0:0:0:0:1')).toBe('2001:db8::1');
      expect(canonicalIp('::ffff:203.0.113.7')).toBe('203.0.113.7');
      expect(canonicalIp('fe80::1%eth0')).toBe('fe80::1');
      expect(() => canonicalIp('not-an-ip')).toThrow(KeyError);
      expect(canonicalIban('se45 5000 0000 0583 9825 7466')).toBe('SE4550000000058398257466');
    });

    it('counts an IPv6 host by its /64 and an IPv4 host by its address, for rate limits', () => {
      expect(rateLimitIpBucket('203.0.113.7')).toBe('203.0.113.7');
      expect(rateLimitIpBucket('::ffff:203.0.113.7')).toBe('203.0.113.7');
      expect(rateLimitIpBucket('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64');
      expect(rateLimitIpBucket('2001:DB8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64');
      expect(rateLimitIpBucket('2001:db8::5')).toBe('2001:db8:0:0::/64');
      expect(rateLimitIpBucket('::1')).toBe('0:0:0:0::/64');
      expect(rateLimitIpBucket('2001:db8:1:2:3::')).toBe('2001:db8:1:2::/64');
      expect(rateLimitIpBucket('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
      const ring = parseKeyring(`1:${key()}`, hmac, 'IP_HASH_KEYS');
      const bucket = (ip: string) => rateLimitHash(ring, 'ip', ip);
      expect(bucket('2001:db8:1:2::1')).toBe(bucket('2001:db8:1:2:ffff::9'));
      expect(bucket('2001:db8:1:2::1')).not.toBe(bucket('2001:db8:1:3::1'));
      expect(bucket('203.0.113.7')).not.toBe(bucket('203.0.113.8'));
      // Not an address (an email or device code in the ip scope): hashed as it is.
      expect(bucket('someone@example.test')).toBe(bucket('someone@example.test'));
    });

    it('stores a hash with its key version, as the database columns expect', () => {
      const ring = parseKeyring(`4:${key()}`, hmac, 'IP_HASH_KEYS');
      const stored = hashIp(ring, '203.0.113.7');
      expect(stored.keyVersion).toBe(4);
      expect(stored.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(hashIp(ring, '::ffff:203.0.113.7')).toEqual(stored);
      expect(hashIp(ring, '203.0.113.8').hash).not.toBe(stored.hash);
    });

    it('hashes an IPv6 address by its /64, which a home keeps while its computers change the rest', () => {
      const ring = parseKeyring(`1:${key()}`, hmac, 'IP_HASH_KEYS');
      const monday = hashIp(ring, '2001:db8:1:2:aaaa:bbbb:cccc:dddd');
      expect(hashIp(ring, '2001:db8:1:2:1234::9')).toEqual(monday);
      expect(ipHashCandidates(ring, '2001:db8:1:2::9')).toEqual([monday]);
      expect(ipMatches(ring, '2001:db8:1:2::9', monday)).toBe(true);
      expect(ipMatches(ring, '2001:db8:1:3::9', monday)).toBe(false);
    });

    it("AT-26 (helper half) an IP hashed under last month's key still matches after rotation", () => {
      const lastMonth = key();
      const before = parseKeyring(`1:${lastMonth}`, hmac, 'IP_HASH_KEYS');
      const stored = hashIp(before, '198.51.100.23');
      // The monthly rotation adds version 2 and keeps version 1 (10.6).
      const after = parseKeyring(`2:${key()},1:${lastMonth}`, hmac, 'IP_HASH_KEYS');
      expect(after.current).toBe(2);
      expect(hashIp(after, '198.51.100.23').hash).not.toBe(stored.hash);
      expect(ipMatches(after, '198.51.100.23', stored)).toBe(true);
      expect(ipHashCandidates(after, '198.51.100.23')).toContainEqual(stored);
      // Once version 1 is dropped, it no longer matches.
      const later = parseKeyring(`3:${key()},2:${key()}`, hmac, 'IP_HASH_KEYS');
      expect(ipMatches(later, '198.51.100.23', stored)).toBe(false);
    });

    it('never lets an IP and an account number share a hash under one key', () => {
      const ring = parseKeyring(`1:${key()}`, hmac, 'IP_HASH_KEYS');
      expect(hashIp(ring, '1.2.3.4').hash).not.toBe(
        hashAccount(ring, { country: 'US', bankId: '1', number: '1.2.3.4' }).hash,
      );
    });
  });

  describe('bank accounts (plan 7.4, 12.3)', () => {
    const ring = () => parseKeyring(`1:${key()}`, hmac, 'ACCOUNT_HASH_KEYS');

    it('hashes an IBAN the same in paper and electronic form, and refuses a mistyped one', () => {
      const keys = ring();
      const electronic = hashAccount(keys, { iban: 'SE4550000000058398257466' });
      expect(hashAccount(keys, { iban: 'IBAN SE45 5000 0000 0583 9825 7466' })).toEqual(electronic);
      expect(hashAccount(keys, { iban: 'se45-5000-0000-0583-9825-7466' })).toEqual(electronic);
      expect(() => canonicalIban('SE4550000000058398257467')).toThrow(/Not a valid IBAN/);
      expect(() => canonicalIban('12345')).toThrow(/Not a valid IBAN/);
    });

    it('hashes a domestic number with its country and bank, so two banks never collide', () => {
      const keys = ring();
      const first = hashAccount(keys, { country: 'us', bankId: '021000021', number: '12345678' });
      expect(
        hashAccount(keys, { country: 'US', bankId: '021 000 021', number: '1234-5678' }),
      ).toEqual(first);
      expect(
        hashAccount(keys, { country: 'US', bankId: '011000015', number: '12345678' }).hash,
      ).not.toBe(first.hash);
      expect(canonicalBankAccount({ country: 'GB', bankId: '20-00-00', number: '55779911' })).toBe(
        'GB|200000|55779911',
      );
      expect(() =>
        canonicalBankAccount({ country: 'GBR', bankId: '1', number: '12345678' }),
      ).toThrow(KeyError);
    });
  });

  describe('sealing (AES-256-GCM)', () => {
    const ring = () => parseKeyring(`1:${key()}`, { min: 32, max: 32 }, 'SEALING_KEYS');

    it('round-trips under the current key, with a fresh nonce each time', () => {
      const keys = ring();
      const a = seal(keys, 'IBAN SE45 5000 0000 0583 9825 7466', 'bank_details:creator:1');
      const b = seal(keys, 'IBAN SE45 5000 0000 0583 9825 7466', 'bank_details:creator:1');
      expect(a.keyVersion).toBe(1);
      expect(a.ciphertext.equals(b.ciphertext)).toBe(false);
      expect(a.ciphertext.length).toBeGreaterThanOrEqual(29);
      expect(open(keys, a, 'bank_details:creator:1').toString()).toBe(
        'IBAN SE45 5000 0000 0583 9825 7466',
      );
    });

    it("fails on tampered ciphertext, another row's context or a dropped key", () => {
      const keys = ring();
      const sealed = seal(keys, 'reply body', 'reply:abc');
      for (const index of [0, 12, sealed.ciphertext.length - 1]) {
        const tampered = Buffer.from(sealed.ciphertext);
        tampered[index] = (tampered[index] ?? 0) ^ 1;
        expect(() => open(keys, { ...sealed, ciphertext: tampered }, 'reply:abc')).toThrow(
          /failed authentication/,
        );
      }
      expect(() => open(keys, sealed, 'reply:other')).toThrow(/failed authentication/);
      expect(() =>
        open(keys, { ...sealed, ciphertext: sealed.ciphertext.subarray(0, 20) }, 'reply:abc'),
      ).toThrow(/too short/);
      const rotated = parseKeyring(`2:${key()}`, { min: 32, max: 32 }, 'SEALING_KEYS');
      expect(() => open(rotated, sealed, 'reply:abc')).toThrow(/No key with version 1/);
    });

    it('refuses to seal nothing, which could never be stored or opened', () => {
      expect(() => seal(ring(), '', 'reply:empty')).toThrow(/Nothing to seal/);
    });

    it('still opens values sealed under an older key kept in the keyring', () => {
      const old = key();
      const sealed = seal(parseKeyring(`1:${old}`, { min: 32, max: 32 }, 'SEALING_KEYS'), 'x', 'c');
      const both = parseKeyring(`2:${key()},1:${old}`, { min: 32, max: 32 }, 'SEALING_KEYS');
      expect(open(both, sealed, 'c').toString()).toBe('x');
      expect(seal(both, 'y', 'c').keyVersion).toBe(2);
    });
  });
});
