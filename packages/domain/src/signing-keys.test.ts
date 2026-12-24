import { generateKeyPairSync, randomBytes, verify, type KeyObject } from 'node:crypto';
import { inspect } from 'node:util';

import { beforeAll, describe, expect, it } from 'vitest';

import { createLogger } from './logging';
import {
  formatSigningKey,
  keyFingerprint,
  parseSigningKey,
  publicSigningKey,
  readPublicKeys,
  SigningKey,
  signingKeyId,
  TrustedKeys,
} from './signing-keys';

const rsa = (modulusLength = 3072, publicExponent = 65_537): KeyObject =>
  generateKeyPairSync('rsa', { modulusLength, publicExponent }).privateKey;

let one: KeyObject;
let two: KeyObject;
beforeAll(() => {
  one = rsa();
  two = rsa();
}, 60_000);

const NAME = 'LICENCE_SIGNING_KEY';

describe('signing keys (plan 8.3, 8.4, P12)', () => {
  it('take their ID from the key itself, with its purpose', () => {
    const kid = signingKeyId('licence', one);
    expect(kid).toMatch(/^licence-[0-9a-f]{12}$/);
    expect(keyFingerprint(one).startsWith(kid.slice('licence-'.length))).toBe(true);
    expect(signingKeyId('licence', new SigningKey(kid, one).publicKey)).toBe(kid);
    expect(signingKeyId('release', one)).toBe(kid.replace('licence', 'release'));
    expect(signingKeyId('licence', two)).not.toBe(kid);
  });

  it('sign the exact bytes with PKCS#1 v1.5 and SHA-256, by a trusted key only', () => {
    const key = new SigningKey(signingKeyId('licence', one), one);
    const other = new SigningKey(signingKeyId('licence', two), two);
    const trusted = new TrustedKeys([key, other]);
    const message = randomBytes(100);
    const signature = key.sign(message);
    // Node's default padding for RSA is PKCS#1 v1.5.
    expect(verify('sha256', message, key.publicKey, signature)).toBe(true);
    expect(trusted.verify(key.kid, message, signature)).toBe(true);

    expect(trusted.verify(other.kid, message, signature)).toBe(false);
    expect(trusted.verify('licence-000000000000', message, signature)).toBe(false);
    expect(trusted.verify(key.kid, Buffer.concat([message, Buffer.from(' ')]), signature)).toBe(
      false,
    );
    expect(trusted.verify(key.kid, message, signature.subarray(1))).toBe(false);
    expect(trusted.verify(key.kid, message, Buffer.alloc(0))).toBe(false);
  });

  it('are RSA-3072 with the usual exponent, and nothing else', () => {
    expect(() => new SigningKey('licence-x', rsa(2048))).toThrow(/not an RSA-3072 key/);
    expect(() => new SigningKey('licence-x', rsa(3072, 3))).toThrow(/unusual exponent/);
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    expect(() => new SigningKey('licence-x', privateKey)).toThrow(/not an RSA-3072 key/);
    expect(() => new TrustedKeys([{ kid: 'licence-x', publicKey }])).toThrow(/not an RSA-3072/);
    const key = new SigningKey('licence-x', one);
    expect(() => new SigningKey('licence-x', key.publicKey)).toThrow(/not a private key/);
    expect(() => new TrustedKeys([key, key])).toThrow(/listed twice/);
  }, 30_000);

  it('never print themselves', () => {
    const key = new SigningKey(signingKeyId('licence', one), one);
    const lines: string[] = [];
    const log = createLogger({}, { write: (line: string) => void lines.push(line) });
    log.info({ signing: key, nested: { key } }, `signing with ${key}`);
    const shown = [inspect(key), inspect({ key }), JSON.stringify({ key }), String(key), ...lines];
    const secret = one.export({ format: 'jwk' }).d ?? '';
    expect(secret.length).toBeGreaterThan(400);
    for (const text of shown) {
      expect(text).toContain(key.kid.slice(-12));
      expect(text).not.toContain(secret.slice(0, 20));
    }
  });
});

describe('a signing key in the environment', () => {
  it('is read back as it was written', () => {
    const kid = signingKeyId('licence', one);
    const value = formatSigningKey(kid, one);
    const read = parseSigningKey(value, { name: NAME, purpose: 'licence' });
    expect(read.kid).toBe(kid);
    const trusted = new TrustedKeys([{ kid, publicKey: new SigningKey(kid, one).publicKey }]);
    expect(trusted.verify(kid, Buffer.from('x'), read.sign(Buffer.from('x')))).toBe(true);
  });

  it('is refused when it is malformed, another key, or a test key, and never quoted', () => {
    const kid = signingKeyId('licence', one);
    const value = formatSigningKey(kid, one);
    const body = value.slice(kid.length + 1);
    const parse = (text: string, allowTestKeys = false) =>
      parseSigningKey(text, { name: NAME, purpose: 'licence', allowTestKeys });
    const cases: [string, RegExp][] = [
      ['', /not <key ID>:<base64 key>/],
      [body, /not <key ID>:<base64 key>/],
      [`${kid}:${body.slice(0, 400)}`, /not hold a readable PKCS#8 key/],
      [formatSigningKey(kid, two), /does not hold the licence key its ID names/],
      // A release key by mistake: its ID says release, or has been changed to say licence.
      [formatSigningKey(signingKeyId('release', one), one), /does not hold the licence key/],
      [formatSigningKey('TEST-licence-current', one), /published test key/],
    ];
    for (const [text, problem] of cases) {
      let message = '';
      try {
        parse(text);
      } catch (error) {
        message = inspect(error);
      }
      expect(message).toMatch(problem);
      expect(message).toContain(NAME);
      expect(message).not.toContain(body.slice(0, 24));
    }
    expect(parse(formatSigningKey('TEST-licence-current', one), true).kid).toBe(
      'TEST-licence-current',
    );
  });
});

describe('the list of public keys (packages/config/signing-keys.json)', () => {
  const entry = (purpose: 'release' | 'licence', slot: 'current' | 'next', key: KeyObject) =>
    publicSigningKey(signingKeyId(purpose, key), slot, key);

  it('is read by purpose', () => {
    const list = {
      release: [entry('release', 'current', one)],
      licence: [entry('licence', 'current', two)],
    };
    const read = readPublicKeys(JSON.parse(JSON.stringify(list)));
    expect(read.release.map((key) => [key.kid, key.slot])).toEqual([
      [signingKeyId('release', one), 'current'],
    ]);
    const key = new SigningKey(signingKeyId('licence', two), two);
    const message = Buffer.from('message');
    expect(new TrustedKeys(read.licence).verify(key.kid, message, key.sign(message))).toBe(true);
    expect(readPublicKeys({ release: [], licence: [] })).toEqual({ release: [], licence: [] });
  });

  it('is refused with any mistake in it', () => {
    const good = entry('licence', 'current', one);
    const refused = (licence: unknown[], release: unknown[] = []) => {
      try {
        readPublicKeys({ release, licence });
        return 'accepted';
      } catch (error) {
        return error instanceof Error ? error.message : '';
      }
    };
    expect(refused([good])).toBe('accepted');
    expect(refused([{ ...good, kid: 'licence-0123456789ab' }])).toMatch(/not the ID of its key/);
    expect(refused([{ ...good, slot: 'spare' }])).toMatch(/not current, next or former/);
    expect(refused([{ ...good, n: 'AQAB' }])).toMatch(/not an RSA-3072 key|not a readable/);
    expect(refused([{ kid: good.kid, slot: 'current' }])).toMatch(/needs its kid, n and e/);
    expect(refused(['licence'])).toMatch(/needs its kid, n and e/);
    expect(refused([good, entry('licence', 'current', two)])).toMatch(/two current licence keys/);
    expect(refused([good, { ...good, slot: 'next' }])).toMatch(/are the same key/);
    // One key may not do both jobs.
    expect(refused([good], [entry('release', 'current', one)])).toMatch(/are the same key/);
    expect(() => readPublicKeys({ release: [] })).toThrow(/no licence keys/);
    expect(() => readPublicKeys(null)).toThrow(/no release keys/);
  });
});
