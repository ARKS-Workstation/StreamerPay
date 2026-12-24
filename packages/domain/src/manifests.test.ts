import { generateKeyPairSync } from 'node:crypto';

import type { SignedManifest } from '@sp/api-contract';
import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  acceptManifest,
  buildManifest,
  compareVersions,
  signManifest,
  verifyManifest,
  type NewManifest,
  type ReleaseTarget,
} from './manifests';
import { SigningKey, TrustedKeys } from './signing-keys';

const newKey = (kid: string) =>
  new SigningKey(kid, generateKeyPairSync('rsa', { modulusLength: 3072 }).privateKey);

let current: SigningKey;
let next: SigningKey;
let stranger: SigningKey;
let trusted: TrustedKeys;
beforeAll(() => {
  [current, next, stranger] = [newKey('current'), newKey('next'), newKey('stranger')];
  trusted = new TrustedKeys([current, next]);
}, 60_000);

const TARGET: ReleaseTarget = { game: 'horror', platform: 'windows', channel: 'stable' };
const NOW = new Date('2027-03-01T12:00:00Z');
const RELEASE: NewManifest = {
  ...TARGET,
  version: '1.3.0',
  required: false,
  minSupported: '1.1.0',
  size: 5_368_709_120,
  notes: 'A café, and “quotes”.\nA second line.',
  sha256: 'ab'.repeat(32),
  issuedAt: new Date('2027-02-28T09:00:00.123Z'),
  expiresAt: new Date('2027-05-29T09:00:00Z'),
  manifestSeq: 42,
};
const signed = (change: Partial<NewManifest> = {}, key = current): SignedManifest =>
  signManifest(buildManifest({ ...RELEASE, ...change }), key);

/** Any bytes at all, rightly signed: what `signManifest` refuses to make. */
const packed = (bytes: Buffer, key = current): SignedManifest => ({
  payload_b64: bytes.toString('base64'),
  sig_b64: key.sign(bytes).toString('base64'),
  key_id: key.kid,
});

/** A game: the version it runs, and what it remembers of the manifests it accepted. */
class Game {
  running = '1.2.0';
  offered: string | null = null;
  lastSeq: number | null = null;

  receive(manifest: unknown, now = NOW): string {
    const verdict = acceptManifest(manifest, {
      trusted,
      target: TARGET,
      now,
      lastSeq: this.lastSeq,
    });
    if (!verdict.ok) return verdict.reason;
    this.offered = verdict.manifest.version;
    this.lastSeq = verdict.manifest.manifest_seq;
    return 'accepted';
  }
}

describe('building a manifest (plan 8.4)', () => {
  it('writes every field of the contract, as the bytes that are signed and sent', () => {
    const bytes = buildManifest(RELEASE);
    expect(JSON.parse(bytes.toString('utf8'))).toEqual({
      game: 'horror',
      platform: 'windows',
      channel: 'stable',
      version: '1.3.0',
      required: false,
      min_supported: '1.1.0',
      size: 5_368_709_120,
      notes: 'A café, and “quotes”.\nA second line.',
      sha256: 'ab'.repeat(32),
      issued_at: '2027-02-28T09:00:00Z',
      expires_at: '2027-05-29T09:00:00Z',
      manifest_seq: 42,
    });
    const sent = signManifest(bytes, current);
    expect(Buffer.from(sent.payload_b64, 'base64').equals(bytes)).toBe(true);
    expect(sent.key_id).toBe('current');
    // Notes written on Windows do not carry its line ends into the game.
    const windows = buildManifest({ ...RELEASE, notes: 'one\r\ntwo\rthree' });
    expect(JSON.parse(windows.toString('utf8'))).toMatchObject({ notes: 'one\ntwo\nthree' });
  });

  it('refuses one that no game could use, or that would trap players', () => {
    const refused = (change: Partial<NewManifest>) => {
      try {
        buildManifest({ ...RELEASE, ...change });
        return 'built';
      } catch (error) {
        return error instanceof Error ? `${error.name}: ${error.message}` : '';
      }
    };
    expect(refused({})).toBe('built');
    expect(refused({ version: '1.3' })).toMatch(/ManifestError: The manifest's version/);
    expect(refused({ sha256: 'AB'.repeat(32) })).toMatch(/sha256/);
    expect(refused({ size: 0 })).toMatch(/size/);
    expect(refused({ size: 1.5 })).toMatch(/size/);
    expect(refused({ manifestSeq: 0 })).toMatch(/manifest_seq/);
    expect(refused({ notes: 'x'.repeat(10_001) })).toMatch(/notes/);
    expect(refused({ expiresAt: RELEASE.issuedAt })).toMatch(/expires before it is issued/);
    expect(refused({ minSupported: '1.3.1' })).toMatch(/newer than the release itself/);
    // A rollback points at an older build, and is fine.
    expect(refused({ version: '1.2.0', manifestSeq: 43 })).toBe('built');
  });
});

describe('signing a manifest', () => {
  it('never signs what no game would accept', () => {
    const refused = (bytes: Buffer) => {
      try {
        signManifest(bytes, current);
        return 'signed';
      } catch (error) {
        return error instanceof Error ? `${error.name}: ${error.message}` : '';
      }
    };
    expect(refused(buildManifest(RELEASE))).toBe('signed');
    expect(refused(Buffer.from('a program'))).toMatch(/ManifestError: .*malformed/);
    expect(refused(Buffer.from('{}'))).toMatch(/malformed/);
    // Every character six bytes long as JSON: more than a game reads.
    expect(refused(buildManifest({ ...RELEASE, notes: '\u0001'.repeat(10_000) }))).toMatch(
      /malformed/,
    );
  });
});

describe('checking a manifest', () => {
  it('accepts one signed by the current or the next key', () => {
    for (const key of [current, next]) {
      const verdict = verifyManifest(signed({}, key), trusted);
      expect(verdict).toMatchObject({ ok: true, manifest: { version: '1.3.0', manifest_seq: 42 } });
    }
    expect(verifyManifest(signed({}, stranger), trusted)).toEqual({
      ok: false,
      reason: 'unknown_key',
    });
    expect(verifyManifest({ ...signed(), key_id: 'next' }, trusted)).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it('AT-32 fails with any byte of the payload or the signature changed, and the game keeps its version', () => {
    const game = new Game();
    expect(game.receive(signed({ version: '1.2.1', manifestSeq: 41 }))).toBe('accepted');
    const good = signed();
    const refused = (change: Partial<SignedManifest>, where: string) => {
      expect({ where, result: game.receive({ ...good, ...change }) }).toEqual({
        where,
        result: 'bad_signature',
      });
      expect(game).toMatchObject({ running: '1.2.0', offered: '1.2.1', lastSeq: 41 });
    };
    for (const field of ['payload_b64', 'sig_b64'] as const) {
      const bytes = Buffer.from(good[field], 'base64');
      for (let at = 0; at < bytes.length; at += 1) {
        const changed = Buffer.from(bytes);
        changed[at] = (bytes[at] ?? 0) ^ (1 << (at % 8));
        refused({ [field]: changed.toString('base64') }, `${field} byte ${at}`);
      }
      refused({ [field]: bytes.subarray(0, -1).toString('base64') }, `${field} cut short`);
      const longer = Buffer.concat([bytes, Buffer.from('\n')]);
      refused({ [field]: longer.toString('base64') }, `${field} with a byte more`);
    }
    // Untouched, it is accepted.
    expect(game.receive(good)).toBe('accepted');
    expect(game).toMatchObject({ offered: '1.3.0', lastSeq: 42 });
  });

  it('AT-32 fails with any other text for the same bytes', () => {
    // A payload whose base64 ends in padding.
    let notes = 'x';
    while (buildManifest({ ...RELEASE, notes }).length % 3 !== 1) notes += 'x';
    const good = signed({ notes });
    expect(good.payload_b64).toMatch(/[A-Za-z0-9+/]==$/);
    // Text that a forgiving decoder reads as the very same bytes: the last one sets unused bits.
    const others: Partial<SignedManifest>[] = [
      { sig_b64: ` ${good.sig_b64}` },
      { sig_b64: good.sig_b64.replace(/\+/g, '-').replace(/\//g, '_') },
      { payload_b64: `${good.payload_b64}\n` },
      { payload_b64: good.payload_b64.replace(/=+$/, '') },
      { payload_b64: good.payload_b64.replace(/.==$/, (end) => `${nextLetter(end[0])}==`) },
    ];
    const game = new Game();
    for (const change of others) {
      const [[field, text]] = Object.entries(change) as [[keyof SignedManifest, string]];
      expect(text).not.toBe(good[field]);
      expect(Buffer.from(text, 'base64').equals(Buffer.from(good[field], 'base64'))).toBe(true);
      expect(game.receive({ ...good, ...change })).toBe('malformed');
    }
    expect(game).toMatchObject({ offered: null, lastSeq: null });
    expect(game.receive(good)).toBe('accepted');
  });
  /** The base64 letter after this one: it differs only in its last bit. */
  const nextLetter = (letter = '') => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    return alphabet[alphabet.indexOf(letter) + 1];
  };

  it('AT-33 refuses a lower sequence than the last one accepted', () => {
    const game = new Game();
    expect(game.receive(signed({ manifestSeq: 42 }))).toBe('accepted');
    expect(game.receive(signed({ manifestSeq: 41, version: '1.2.9' }))).toBe('older_sequence');
    expect(game.receive(signed({ manifestSeq: 1, version: '1.0.0', minSupported: '1.0.0' }))).toBe(
      'older_sequence',
    );
    expect(game).toMatchObject({ offered: '1.3.0', lastSeq: 42 });
    // The same one again is how a game hears that nothing is new.
    expect(game.receive(signed({ manifestSeq: 42 }))).toBe('accepted');
    // A rollback by the company: a higher sequence that points at the older build.
    expect(game.receive(signed({ manifestSeq: 43, version: '1.2.0' }))).toBe('accepted');
    expect(game).toMatchObject({ offered: '1.2.0', lastSeq: 43 });
  });

  it('AT-33 remembers the highest sequence through any order of arrival', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 1, max: 6 }), { maxLength: 12 }), (sequences) => {
        const game = new Game();
        let highest = 0;
        for (const sequence of sequences) {
          const result = game.receive(prepared.get(sequence));
          expect(result).toBe(sequence < highest ? 'older_sequence' : 'accepted');
          highest = Math.max(highest, sequence);
          expect(game.lastSeq).toBe(highest);
        }
      }),
    );
  });
  // Signed once: a signature takes milliseconds, and the property needs hundreds.
  const prepared = new Map<number, SignedManifest>();
  beforeAll(() => {
    for (let sequence = 1; sequence <= 6; sequence += 1) {
      prepared.set(sequence, signed({ manifestSeq: sequence }));
    }
  });

  it('refuses one for another game, platform or channel, and an expired one', () => {
    const game = new Game();
    expect(game.receive(signed({ game: 'cozy' }))).toBe('wrong_target');
    expect(game.receive(signed({ platform: 'macos' }))).toBe('wrong_target');
    expect(game.receive(signed({ channel: 'early' }))).toBe('wrong_target');
    const expiry = RELEASE.expiresAt.getTime();
    expect(game.receive(signed(), new Date(expiry))).toBe('expired');
    expect(game.receive(signed(), new Date(expiry - 1))).toBe('accepted');
    // JavaScript would read this date as 2 March.
    const text = buildManifest(RELEASE).toString('utf8').replace('2027-05-29', '2027-02-30');
    expect(game.receive(packed(Buffer.from(text)))).toBe('malformed');
  });

  it('never throws, whatever it is given', () => {
    const good = signed();
    const nonsense: unknown[] = [
      undefined,
      null,
      '',
      7,
      [],
      {},
      { ...good, payload_b64: undefined },
      { ...good, payload_b64: 5 },
      { ...good, payload_b64: '*' },
      { ...good, sig_b64: '' },
      { ...good, key_id: '__proto__' },
      { ...good, key_id: 'x'.repeat(65) },
      packed(Buffer.from('null')),
      packed(Buffer.from('[]')),
      packed(Buffer.from('not JSON')),
      packed(Buffer.from([0xff, 0xfe, 0x7b, 0x7d])),
    ];
    for (const input of nonsense) {
      expect(verifyManifest(input, trusted)).toMatchObject({ ok: false });
    }
    fc.assert(
      fc.property(fc.anything(), (input) => !verifyManifest(input, trusted).ok),
      { numRuns: 200 },
    );
  });
});

describe('comparing versions', () => {
  it('orders them as SemVer does', () => {
    // The precedence example of semver.org, and numbers that text would order wrongly.
    const ordered = [
      '0.9.9',
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-beta',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0-rc.1',
      '1.0.0',
      '1.2.0',
      '1.10.0',
      '1.10.1-x-y.1',
      '1.10.1',
      '9007199254740993.0.0',
      '9007199254740994.0.0',
    ];
    for (const [i, a] of ordered.entries()) {
      for (const [j, b] of ordered.entries()) {
        expect({ a, b, order: compareVersions(a, b) }).toEqual({ a, b, order: Math.sign(i - j) });
      }
    }
    expect(compareVersions('1.3.0+7', '1.3.0+8')).toBe(0);
    expect(compareVersions('1.3.0+7', '1.3.0')).toBe(0);
  });
});
