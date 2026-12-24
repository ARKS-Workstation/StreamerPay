import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { LicenceClaims, LicenceHeader, ReleaseManifest } from '@sp/api-contract';
import { SIGNING_PUBLIC_KEYS } from '@sp/config';
import { readPublicKeys } from '@sp/domain';
import { Value } from 'typebox/value';
import { describe, expect, it } from 'vitest';

import { readTestKeys, VECTORS_DIR, vectorFiles } from './cli';
import type { Vectors } from './vectors';

const text = (name: string) => readFileSync(join(VECTORS_DIR, name), 'utf8');
const file = <Name extends keyof Vectors>(name: Name) => JSON.parse(text(name)) as Vectors[Name];

const keys = file('TEST-keys.json').keys;
const manifests = file('TEST-manifests.json');
const sequences = file('TEST-manifest-sequences.json');
const tokens = file('TEST-licence-tokens.json');

/** Checks a signature with WebCrypto, which neither the generator nor the library uses. */
async function signatureHolds(kid: string, bytes: Buffer, signature: Buffer): Promise<boolean> {
  const { jwk } = keys.find((key) => key.kid === kid) ?? {};
  if (!jwk) return false;
  const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
  const publicHalf = { kty: 'RSA', n: jwk.n ?? '', e: jwk.e ?? '' };
  const key = await crypto.subtle.importKey('jwk', publicHalf, algorithm, false, ['verify']);
  return crypto.subtle.verify(algorithm, key, new Uint8Array(signature), new Uint8Array(bytes));
}
const base64 = (value = '') => Buffer.from(value, 'base64');

/** How many bytes two buffers of one length differ in. */
const differences = (a: Buffer, b: Buffer): number =>
  a.length === b.length ? [...a].filter((byte, i) => byte !== b[i]).length : Infinity;

describe('the test keys (plan 8.3, 8.4, P12)', () => {
  it('are RSA-3072 pairs of both kinds, and every one is labelled TEST', () => {
    expect(keys.map((key) => key.kid)).toEqual([
      'TEST-release-current',
      'TEST-release-next',
      'TEST-release-unknown',
      'TEST-licence-current',
      'TEST-licence-next',
      'TEST-licence-unknown',
    ]);
    for (const { jwk, public_pem } of keys) {
      expect(Buffer.from(jwk.n ?? '', 'base64url')).toHaveLength(3072 / 8);
      expect(jwk.e).toBe('AQAB');
      expect(public_pem).toMatch(/^-----BEGIN PUBLIC KEY-----\n/);
    }
    expect(new Set(keys.map((key) => key.jwk.n)).size).toBe(keys.length);
  });

  it('are in no list of keys that a game or a server trusts', () => {
    const listed = JSON.stringify(SIGNING_PUBLIC_KEYS);
    expect(listed).not.toContain('TEST');
    for (const { jwk } of keys) expect(listed).not.toContain(jwk.n);
    // And they could not be listed: a listed ID comes from the key itself.
    const [first] = keys;
    const entry = { kid: first?.kid, slot: 'current', n: first?.jwk.n, e: first?.jwk.e };
    expect(() => readPublicKeys({ release: [entry], licence: [] })).toThrow(
      /TEST-release-current is not the ID of its key/,
    );
  });
});

describe('the vector files', () => {
  it('are what `pnpm conformance:vectors` makes from the committed keys', async () => {
    const files = vectorFiles(await readTestKeys());
    expect(readdirSync(VECTORS_DIR).sort()).toEqual(files.map(([name]) => name).sort());
    for (const [name, content] of files) {
      expect(text(name) === content, `${name} is out of date: run pnpm conformance:vectors`).toBe(
        true,
      );
    }
  });

  it('say TEST in their names and first, and hold no key file and no whole token', () => {
    for (const name of readdirSync(VECTORS_DIR)) {
      expect(name).toMatch(/^TEST-/);
      const content = text(name);
      expect(content).toMatch(/^\{\n {2}"notice": "TEST ONLY\. /);
      // So a secret scanner needs no exception for this folder, and still finds a real one in it.
      expect(content).not.toMatch(/PRIVATE KEY/);
      expect(content).not.toMatch(/ey[A-Za-z0-9_-]{17,}\.ey/);
    }
  });
});

describe('the manifests', () => {
  const [good] = manifests.cases;
  const payload = base64(good?.signed.payload_b64);
  const signature = base64(good?.signed.sig_b64);

  it('are signed, or not, as they say', async () => {
    for (const { name, signed, accept, reason } of manifests.cases) {
      const holds = await signatureHolds(
        signed.key_id,
        base64(signed.payload_b64),
        base64(signed.sig_b64),
      );
      const trusted = manifests.trusted_kids.includes(signed.key_id);
      if (reason === 'bad_signature') expect({ name, holds }).toEqual({ name, holds: false });
      else if (reason === 'unknown_key')
        expect({ name, trusted }).toEqual({ name, trusted: false });
      else if (accept || reason === 'wrong_target' || reason === 'expired') {
        // Nothing but the target or the time is wrong with these.
        expect({ name, holds, trusted }).toEqual({ name, holds: true, trusted: true });
      } else expect(reason).toBe('malformed');
    }
  });

  it('hold one-byte changes of the payload and of the signature', () => {
    const changed = manifests.cases.filter((one) => one.name.startsWith('one byte of'));
    expect(changed).toHaveLength(6);
    for (const { name, signed, accept } of changed) {
      const bytes =
        differences(base64(signed.payload_b64), payload) +
        differences(base64(signed.sig_b64), signature);
      expect({ name, bytes, accept }).toEqual({ name, bytes: 1, accept: false });
    }
  });

  it('keep the contract where they are accepted', () => {
    const accepted = manifests.cases.filter((one) => one.accept);
    expect(accepted).toHaveLength(5);
    for (const { signed, manifest } of accepted) {
      expect(JSON.parse(base64(signed.payload_b64).toString('utf8'))).toEqual(manifest);
      expect(Value.Check(ReleaseManifest, manifest)).toBe(true);
    }
  });

  it('come in sequences that go down, stay, and jump', async () => {
    for (const { steps } of sequences.scenarios) {
      for (const { signed, accept, reason, last_seq } of steps) {
        const { manifest_seq } = JSON.parse(base64(signed.payload_b64).toString('utf8')) as {
          manifest_seq: number;
        };
        // A lower sequence is refused although its signature is right.
        const holds = await signatureHolds(
          signed.key_id,
          base64(signed.payload_b64),
          base64(signed.sig_b64),
        );
        expect(holds).toBe(reason !== 'bad_signature');
        if (accept) expect(manifest_seq).toBe(last_seq);
        else if (reason === 'older_sequence') expect(manifest_seq).toBeLessThan(last_seq);
      }
    }
    expect(sequences.scenarios).toHaveLength(6);
  });
});

describe('the licence tokens', () => {
  const [good] = tokens.cases;
  const read = (part = '') => Buffer.from(part, 'base64url');

  it('are signed, or not, as they say', async () => {
    for (const { name, jwt_parts, reason } of tokens.cases) {
      const [header = '', payload = '', signature = ''] = jwt_parts;
      const { alg, kid = '' } = JSON.parse(read(header).toString('utf8')) as {
        alg?: string;
        kid?: string;
      };
      const input = Buffer.from(`${header}.${payload}`);
      const holds = await signatureHolds(kid, input, read(signature));
      const trusted = tokens.trusted_kids.includes(kid);
      if (reason === 'bad_signature') {
        expect({ name, alg, holds }).toEqual({ name, alg: 'RS256', holds: false });
      } else if (reason === 'wrong_algorithm') {
        expect(alg, name).not.toBe('RS256');
      } else if (reason === 'unknown_key') {
        // Rightly signed, by a key that signs no licences.
        expect({ name, holds, trusted }).toEqual({ name, holds: true, trusted: false });
      } else if (reason !== 'malformed') {
        // Accepted, or refused only for a claim or the time: the signature is right.
        expect({ name, alg, holds, trusted }).toEqual({
          name,
          alg: 'RS256',
          holds: true,
          trusted: true,
        });
      }
    }
  });

  it('hold one-byte changes of the claims and of the signature', () => {
    const changed = tokens.cases.filter((one) => one.name.startsWith('one byte of'));
    expect(changed).toHaveLength(4);
    for (const { name, jwt_parts, accept } of changed) {
      const bytes = jwt_parts
        .map((part, i) => differences(read(part), read(good?.jwt_parts[i])))
        .reduce((sum, count) => sum + count);
      expect({ name, bytes, accept }).toEqual({ name, bytes: 1, accept: false });
    }
  });

  it('keep the contract where they are accepted, for every kind of licence', () => {
    const accepted = tokens.cases.filter((one) => one.accept);
    const kinds = new Set<string>();
    for (const { jwt_parts, claims } of accepted) {
      const [header, payload] = jwt_parts;
      expect(Value.Check(LicenceHeader, JSON.parse(read(header).toString('utf8')))).toBe(true);
      expect(JSON.parse(read(payload).toString('utf8'))).toEqual(claims);
      expect(Value.Check(LicenceClaims, claims)).toBe(true);
      kinds.add((claims as LicenceClaims).kind);
    }
    expect([...kinds].sort()).toEqual(['creator', 'playtest', 'purchase', 'review']);
  });

  it('try every way round the signature: no algorithm, and the public key as a secret', () => {
    const algorithms = tokens.cases
      .filter((one) => one.reason === 'wrong_algorithm')
      .map((one) => {
        const [header] = one.jwt_parts;
        return (JSON.parse(read(header).toString('utf8')) as { alg?: string }).alg;
      });
    expect(new Set(algorithms)).toEqual(new Set(['none', 'nOnE', 'HS256', 'RS512', undefined]));
  });
});
