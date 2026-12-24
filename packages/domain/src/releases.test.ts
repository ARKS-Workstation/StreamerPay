import { generateKeyPairSync } from 'node:crypto';

import type { ReleaseManifest } from '@sp/api-contract';
import { describe, expect, it } from 'vitest';

import { buildManifest, signManifest } from './manifests';
import {
  buildFileName,
  buildObjectKey,
  buildType,
  isBuildObjectKey,
  loadReleaseKeys,
  manifestObjectKey,
  readReleaseListing,
  readReleaseRegistration,
} from './releases';
import { publicSigningKey, SigningKey, signingKeyId } from './signing-keys';

const SHA256 = 'ab'.repeat(32);
const BUILD = { game: 'horror', platform: 'windows', version: '1.3.0', sha256: SHA256 } as const;
const newKey = () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
  return new SigningKey(signingKeyId('release', privateKey), privateKey);
};

describe('where a build is stored (plan 8.4)', () => {
  it('names its game, platform, hash and version, in letters every bucket takes', () => {
    const key = buildObjectKey(BUILD, 'zip');
    expect(key).toBe(`builds/horror/windows/${SHA256}/horror-1.3.0-windows.zip`);
    expect(buildFileName(key)).toBe('horror-1.3.0-windows.zip');
    // `assertKey` of the storage client would refuse a plus.
    expect(buildObjectKey({ ...BUILD, version: '1.3.0+7' }, 'zip')).toMatch(/horror-1\.3\.0_7-win/);
  });

  it('is the only place a manifest may point at', () => {
    expect(isBuildObjectKey(BUILD, buildObjectKey(BUILD, 'zip'))).toBe(true);
    for (const other of [
      buildObjectKey({ ...BUILD, sha256: 'cd'.repeat(32) }, 'zip'),
      buildObjectKey({ ...BUILD, version: '1.2.0' }, 'zip'),
      buildObjectKey({ ...BUILD, platform: 'macos' }, 'zip'),
      buildObjectKey(BUILD, 'dmg'),
      `${buildObjectKey(BUILD, 'zip')}/x.zip`,
      `../${buildObjectKey(BUILD, 'zip')}`,
      '',
    ]) {
      expect(isBuildObjectKey(BUILD, other)).toBe(false);
    }
  });

  it('takes the files a player of the platform can open', () => {
    expect(buildType('windows', 'C:\\builds\\Game.ZIP')).toBe('zip');
    expect(buildType('macos', '/builds/game.v1.dmg')).toBe('dmg');
    for (const [platform, name] of [
      ['windows', 'game.dmg'],
      ['macos', 'game.exe'],
      ['windows', 'game.tar.gz'],
      ['windows', 'zip'],
      ['windows', 'game.zip '],
    ] as const) {
      expect(buildType(platform, name)).toBeNull();
    }
  });
});

describe('release keys and messages (plan 8.4, P12)', { timeout: 60_000 }, () => {
  it('sign with what the games ship with, and still know what a former key signed', () => {
    const [current, next, former] = [newKey(), newKey(), newKey()];
    const list = {
      release: [
        publicSigningKey(former.kid, 'former', former.publicKey),
        publicSigningKey(current.kid, 'current', current.publicKey),
        publicSigningKey(next.kid, 'next', next.publicKey),
      ],
      licence: [],
    };
    const keys = loadReleaseKeys(list);
    expect(keys.signing.kids).toEqual([current.kid, next.kid]);
    expect(keys.known.kids).toEqual([former.kid, current.kid, next.kid]);
    // The company's own list can be read, whatever is in it so far.
    expect(loadReleaseKeys().known.kids.length).toBeGreaterThanOrEqual(0);
  });

  it('keep each signed manifest under a name of its own', () => {
    const key = newKey();
    const signed = (notes: string) =>
      signManifest(
        buildManifest({
          ...BUILD,
          channel: 'stable',
          required: false,
          minSupported: '1.0.0',
          size: 1,
          notes,
          issuedAt: new Date('2027-05-01T00:00:00Z'),
          expiresAt: new Date('2028-05-01T00:00:00Z'),
          manifestSeq: 7,
        }),
        key,
      );
    const names = ['One', 'Two', 'One'].map((notes) => {
      const one = signed(notes);
      const manifest = JSON.parse(
        Buffer.from(one.payload_b64, 'base64').toString('utf8'),
      ) as ReleaseManifest;
      return manifestObjectKey(manifest, one);
    });
    expect(names[0]).toMatch(/^manifests\/horror\/windows\/stable\/7-[0-9a-f]{12}\.json$/);
    expect(names[1]).not.toBe(names[0]);
    expect(names[2]).toBe(names[0]);
  });

  it('are read only when they are whole', () => {
    const signed = { payload_b64: 'eyJ9', sig_b64: 'AAAA', key_id: 'release-1' };
    const registration = { signed, objectKey: 'builds/x.zip' };
    expect(readReleaseRegistration(registration)).toEqual(registration);
    for (const other of [null, {}, { signed }, { ...registration, objectKey: '' }]) {
      expect(readReleaseRegistration(other)).toBeNull();
    }
    const release = {
      channel: 'stable',
      version: '1.0.0',
      manifestSeq: 1,
      sha256: SHA256,
      objectKey: 'builds/x.zip',
      verifiedAt: null,
      failure: 'missing',
      publishedAt: '2027-05-01T00:00:00.000Z',
      signed,
    };
    expect(readReleaseListing({ keyIds: [], releases: [release] })).not.toBeNull();
    for (const change of [
      { manifestSeq: 0 },
      { manifestSeq: 1.5 },
      { channel: 'beta' },
      { failure: 'other' },
    ]) {
      expect(readReleaseListing({ keyIds: [], releases: [{ ...release, ...change }] })).toBeNull();
    }
  });
});
