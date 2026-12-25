import {
  constants,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  type JsonWebKey,
  type KeyObject,
} from 'node:crypto';

/**
 * Builds the test vectors every SDK is checked against (plan 8.3, 8.4, 8.6; AT-32, AT-33): signed
 * manifests, licence tokens and sequences, good and bad. It uses Node's crypto alone and shares no
 * code with the library in `@sp/domain`, so that the two check each other.
 *
 * The keys are TEST keys. Their private halves are published here on purpose, so that anyone can
 * make the same files again: the same keys always give the same bytes.
 */

const NOTICE =
  'TEST ONLY. The private halves of the TEST keys are published, so anyone can sign with them. No ' +
  'game build and no server may ever trust them.';

export type TestKeyPurpose = 'release' | 'licence';

/** `unknown` keys are in no SDK's key set, not even the test one. */
export type TestKeySlot = 'current' | 'next' | 'unknown';

export interface TestKey {
  kid: string;
  purpose: TestKeyPurpose;
  slot: TestKeySlot;
  public_pem: string;
  jwk: JsonWebKey;
}

export interface KeysFile {
  notice: string;
  about: string;
  keys: TestKey[];
}

export interface SignedManifest {
  payload_b64: string;
  sig_b64: string;
  key_id: string;
}

export interface Target {
  game: string;
  platform: string;
  channel: string;
}

export interface ManifestCase {
  name: string;
  signed: SignedManifest;
  accept: boolean;
  /** Why the TypeScript library refuses it. An SDK only has to refuse. */
  reason?: string;
  /** What the payload says, when it is accepted. */
  manifest?: object;
}

export interface ManifestsFile {
  notice: string;
  about: string;
  now: string;
  trusted_kids: string[];
  asked_for: Target;
  cases: ManifestCase[];
}

export interface SequencesFile {
  notice: string;
  about: string;
  now: string;
  trusted_kids: string[];
  scenarios: {
    name: string;
    steps: {
      asked_for: Target;
      signed: SignedManifest;
      accept: boolean;
      reason?: string;
      /** The highest sequence accepted for this target after the step. */
      last_seq: number;
    }[];
  }[];
}

export interface TokenCase {
  name: string;
  /** Joined with dots, these are the token. They are kept apart so no scanner takes them for one. */
  jwt_parts: string[];
  accept: boolean;
  reason?: string;
  claims?: object;
}

export interface TokensFile {
  notice: string;
  about: string;
  /** Unix seconds, as in the claims. */
  now: number;
  trusted_kids: string[];
  expected: { iss: string; aud: string; game: string; install_id: string };
  cases: TokenCase[];
}

export interface Vectors {
  'TEST-keys.json': KeysFile;
  'TEST-manifests.json': ManifestsFile;
  'TEST-manifest-sequences.json': SequencesFile;
  'TEST-licence-tokens.json': TokensFile;
}

const SLOTS: readonly TestKeySlot[] = ['current', 'next', 'unknown'];
const PURPOSES: readonly TestKeyPurpose[] = ['release', 'licence'];

/** New TEST keys. Only needed to replace the committed ones; every vector then changes. */
export function newTestKeys(): TestKey[] {
  return PURPOSES.flatMap((purpose) =>
    SLOTS.map((slot) => {
      const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
      return {
        kid: `TEST-${purpose}-${slot}`,
        purpose,
        slot,
        public_pem: publicKey.export({ type: 'spki', format: 'pem' }) as string,
        jwk: privateKey.export({ format: 'jwk' }),
      };
    }),
  );
}

const NOW = '2027-03-01T12:00:00Z';
const TARGET: Target = { game: 'horror', platform: 'windows', channel: 'stable' };

const keyOf =
  (keys: readonly TestKey[]): KeyOf =>
  (purpose, slot) => {
    const found = keys.find(
      (candidate) => candidate.purpose === purpose && candidate.slot === slot,
    );
    if (!found) throw new Error(`There is no ${purpose} key in the ${slot} slot`);
    return {
      kid: found.kid,
      privateKey: createPrivateKey({ key: found.jwk, format: 'jwk' }),
      pem: found.public_pem,
    };
  };

/** Every file, from the TEST keys. */
export function buildVectors(keys: readonly TestKey[]): Vectors {
  const key = keyOf(keys);
  const trusted = (purpose: TestKeyPurpose) => [
    key(purpose, 'current').kid,
    key(purpose, 'next').kid,
  ];
  return {
    'TEST-keys.json': {
      notice: NOTICE,
      about:
        'The keys of the other files. A test build trusts the current and the next key of each ' +
        'purpose, by `kid`. The unknown ones are trusted by nobody. `jwk` holds the modulus and ' +
        'exponent for engines that load a key by its numbers.',
      keys: [...keys],
    },
    'TEST-manifests.json': {
      notice: NOTICE,
      about:
        'What a game must do with each signed manifest when it asked for `asked_for` at `now` and ' +
        'has accepted no manifest before. `accept` is the rule. `reason` says why one is refused, ' +
        'and need not be matched. A game that refuses keeps the version it runs.',
      now: NOW,
      trusted_kids: trusted('release'),
      asked_for: TARGET,
      cases: manifestCases(key),
    },
    'TEST-manifest-sequences.json': {
      notice: NOTICE,
      about:
        'Give the steps of a scenario to one game, in order. It remembers the highest ' +
        '`manifest_seq` it accepted for each game, platform and channel, which is `last_seq` after ' +
        'the step, and refuses a lower one.',
      now: NOW,
      trusted_kids: trusted('release'),
      scenarios: sequenceScenarios(key('release', 'current')),
    },
    'TEST-licence-tokens.json': {
      notice: NOTICE,
      about:
        'What a game must do with each licence token at `now`, in Unix seconds. Join `jwt_parts` ' +
        'with dots to get the token. `expected` holds what this build and install expect in the ' +
        'claims. `accept` is the rule. `reason` says why one is refused, and need not be matched.',
      now: seconds(NOW),
      trusted_kids: trusted('licence'),
      expected: EXPECTED,
      cases: tokenCases(key, seconds(NOW), EXPECTED),
    },
  };
}

interface Signer {
  kid: string;
  privateKey: KeyObject;
  pem: string;
}
type KeyOf = (purpose: TestKeyPurpose, slot: TestKeySlot) => Signer;

const utf8 = (text: string): Buffer => Buffer.from(text, 'utf8');
const seconds = (iso: string): number => Date.parse(iso) / 1000;

/** RSASSA-PKCS1-v1_5 with SHA-256: the only signature that counts. */
const rs256 = (bytes: Buffer, { privateKey }: Signer): Buffer =>
  sign('sha256', bytes, { key: privateKey, padding: constants.RSA_PKCS1_PADDING });

/** The same bytes with one bit of one byte turned over. */
function changed(bytes: Buffer, at: number): Buffer {
  const copy = Buffer.from(bytes);
  copy[at] = (copy[at] ?? 0) ^ 1;
  return copy;
}

/** Where `text` starts within the bytes. It must be there once. */
function find(bytes: Buffer, text: string): number {
  const at = bytes.indexOf(text);
  if (at < 0 || bytes.indexOf(text, at + 1) >= 0) throw new Error(`"${text}" is not there once`);
  return at;
}

// ---------------------------------------------------------------------------------------------
// Manifests

const MANIFEST = {
  ...TARGET,
  version: '1.3.0',
  required: false,
  min_supported: '1.1.0',
  size: 5_368_709_120,
  // Outside ASCII, and one character outside the 16-bit range, to catch a wrong decoder.
  notes:
    'Chapter 3 no longer stops at the café door.\nNew: Swedish text (åäö) and a song (\u{1d11e}).',
  sha256: '9f2c4e8a1b3d5f7092a4c6e8d0b1f3a5c7e9d1b3f5a7092b4c6d8e0f1a3b5c7d',
  issued_at: '2027-02-28T09:00:00Z',
  expires_at: '2027-05-29T09:00:00Z',
  manifest_seq: 42,
};

const signedBy = (signer: Signer, payload: Buffer, signature = rs256(payload, signer)) => ({
  payload_b64: payload.toString('base64'),
  sig_b64: signature.toString('base64'),
  key_id: signer.kid,
});

const accepted = (name: string, signed: SignedManifest, manifest: object): ManifestCase => ({
  name,
  signed,
  accept: true,
  manifest,
});
const refused = (name: string, reason: string, signed: SignedManifest): ManifestCase => ({
  name,
  signed,
  accept: false,
  reason,
});

/** A good manifest, with this changed in it. Every other one is for a build of the same game. */
export const testManifest = (
  keys: readonly TestKey[],
  change: Partial<typeof MANIFEST> & Record<string, unknown>,
  slot: TestKeySlot = 'current',
): SignedManifest =>
  signedBy(keyOf(keys)('release', slot), utf8(JSON.stringify({ ...MANIFEST, ...change })));

function manifestCases(key: KeyOf): ManifestCase[] {
  const current = key('release', 'current');
  const next = key('release', 'next');
  const unknown = key('release', 'unknown');
  const licence = key('licence', 'current');
  const payload = utf8(JSON.stringify(MANIFEST));
  const signature = rs256(payload, current);
  const good = signedBy(current, payload);
  const sign256 = (manifest: object, signer = current) =>
    signedBy(signer, utf8(JSON.stringify(manifest)));

  const { game, ...rest } = MANIFEST;
  const reordered = { ...rest, game };
  const extended = { ...MANIFEST, future_field: { any: ['thing'] } };
  const secondLeft = { ...MANIFEST, expires_at: '2027-03-01T12:00:01Z' };
  const { sha256: _omitted, ...noHash } = MANIFEST;

  return [
    accepted('signed by the current key', good, MANIFEST),
    accepted('signed by the next key', sign256(MANIFEST, next), MANIFEST),
    accepted(
      'written with other spacing and order: the bytes that came are the bytes that were signed',
      signedBy(current, utf8(JSON.stringify(reordered, null, 2))),
      MANIFEST,
    ),
    accepted('a field this version does not know', sign256(extended), extended),
    accepted('one second left', sign256(secondLeft), secondLeft),

    refused('one byte of the payload changed: the version', 'bad_signature', {
      ...good,
      payload_b64: changed(payload, find(payload, '1.3.0') + 4).toString('base64'),
    }),
    refused('one byte of the payload changed: the hash', 'bad_signature', {
      ...good,
      payload_b64: changed(payload, find(payload, MANIFEST.sha256) + 63).toString('base64'),
    }),
    refused('one byte of the payload changed: the first', 'bad_signature', {
      ...good,
      payload_b64: changed(payload, 0).toString('base64'),
    }),
    refused('one byte of the payload changed: the last', 'bad_signature', {
      ...good,
      payload_b64: changed(payload, payload.length - 1).toString('base64'),
    }),
    refused('one byte of the signature changed: the first', 'bad_signature', {
      ...good,
      sig_b64: changed(signature, 0).toString('base64'),
    }),
    refused('one byte of the signature changed: the last', 'bad_signature', {
      ...good,
      sig_b64: changed(signature, signature.length - 1).toString('base64'),
    }),
    refused('the signature is one byte short', 'bad_signature', {
      ...good,
      sig_b64: signature.subarray(0, -1).toString('base64'),
    }),
    refused('the same JSON written out again with other spacing', 'bad_signature', {
      ...good,
      payload_b64: utf8(JSON.stringify(MANIFEST, null, 1)).toString('base64'),
    }),
    refused('the signature of another manifest', 'bad_signature', {
      ...good,
      sig_b64: sign256({ ...MANIFEST, version: '1.2.0' }).sig_b64,
    }),
    refused('signed by the current key, but names the next one', 'bad_signature', {
      ...good,
      key_id: next.kid,
    }),
    refused(
      'an RSA-PSS signature by the right key',
      'bad_signature',
      signedBy(
        current,
        payload,
        sign('sha256', payload, {
          key: current.privateKey,
          padding: constants.RSA_PKCS1_PSS_PADDING,
          // Without a salt the bytes are the same every time.
          saltLength: 0,
        }),
      ),
    ),
    refused(
      'a SHA-1 signature by the right key',
      'bad_signature',
      signedBy(current, payload, sign('sha1', payload, current.privateKey)),
    ),
    refused('signed by a key no build ships with', 'unknown_key', sign256(MANIFEST, unknown)),
    refused(
      'signed by a licence key, which signs no releases',
      'unknown_key',
      sign256(MANIFEST, licence),
    ),

    refused('for another game', 'wrong_target', sign256({ ...MANIFEST, game: 'cozy' })),
    refused('for another platform', 'wrong_target', sign256({ ...MANIFEST, platform: 'macos' })),
    refused('for another channel', 'wrong_target', sign256({ ...MANIFEST, channel: 'early' })),
    refused(
      'expires at this very second',
      'expired',
      sign256({ ...MANIFEST, expires_at: '2027-03-01T12:00:00Z' }),
    ),
    refused(
      'expired last year',
      'expired',
      sign256({
        ...MANIFEST,
        issued_at: '2026-01-01T00:00:00Z',
        expires_at: '2026-04-01T00:00:00Z',
      }),
    ),
    refused('signed, but not JSON', 'malformed', signedBy(current, utf8('version 1.3.0'))),
    refused('signed, but without the hash of the build', 'malformed', sign256(noHash)),
    refused('the payload is not base64', 'malformed', { ...good, payload_b64: '*not base64*' }),
  ];
}

function sequenceScenarios(signer: Signer): SequencesFile['scenarios'] {
  const manifest = (manifest_seq: number, version: string, target = TARGET) =>
    signedBy(signer, utf8(JSON.stringify({ ...MANIFEST, ...target, version, manifest_seq })));
  const take = (seq: number, version: string, target = TARGET) => ({
    asked_for: target,
    signed: manifest(seq, version, target),
    accept: true,
    last_seq: seq,
  });
  const refuse = (seq: number, version: string, last: number, target = TARGET) => ({
    asked_for: target,
    signed: manifest(seq, version, target),
    accept: false,
    reason: 'older_sequence',
    last_seq: last,
  });
  const early: Target = { ...TARGET, channel: 'early' };
  return [
    {
      name: 'an older manifest is refused, though its signature is right',
      steps: [
        take(41, '1.2.0'),
        take(42, '1.3.0'),
        refuse(41, '1.2.0', 42),
        refuse(1, '1.0.0', 42),
      ],
    },
    {
      name: 'the same manifest again is fine: that is how a game hears that nothing is new',
      steps: [take(42, '1.3.0'), take(42, '1.3.0'), refuse(41, '1.2.0', 42)],
    },
    {
      name: 'a rollback is a new manifest with a higher sequence that points at the older build',
      steps: [take(42, '1.3.0'), take(43, '1.2.0'), refuse(42, '1.3.0', 43)],
    },
    {
      name: 'a gap in the sequence is fine',
      steps: [take(42, '1.3.0'), take(50, '1.4.0'), refuse(49, '1.3.9', 50)],
    },
    {
      name: 'a refused manifest is not remembered',
      steps: [
        take(42, '1.3.0'),
        {
          asked_for: TARGET,
          signed: { ...manifest(99, '9.9.9'), sig_b64: manifest(98, '9.9.8').sig_b64 },
          accept: false,
          reason: 'bad_signature',
          last_seq: 42,
        },
        take(43, '1.3.1'),
      ],
    },
    {
      name: 'each channel counts on its own',
      steps: [
        take(90, '1.4.0-early.1', early),
        take(42, '1.3.0'),
        refuse(89, '1.4.0-early.0', 90, early),
      ],
    },
  ];
}

// ---------------------------------------------------------------------------------------------
// Licence tokens

const EXPECTED = {
  iss: 'streamerpay-test',
  aud: 'streamerpay-game',
  game: 'horror',
  install_id: '7f9c24e8-3b1a-4c7d-9e52-0a6b8c4d1f30',
};
const DAY = 86_400;

/** The licence tokens that a game must refuse, made for this install and this moment. */
export const forgedLicences = (
  keys: readonly TestKey[],
  { now, installId }: { now: Date; installId: string },
): TokenCase[] =>
  tokenCases(keyOf(keys), Math.floor(now.getTime() / 1000), {
    ...EXPECTED,
    install_id: installId,
  }).filter(({ accept }) => !accept);

function tokenCases(key: KeyOf, now: number, expected: typeof EXPECTED): TokenCase[] {
  const current = key('licence', 'current');
  const next = key('licence', 'next');
  const unknown = key('licence', 'unknown');
  const release = key('release', 'current');
  const iat = now - 3 * DAY;
  const claims = {
    iss: expected.iss,
    aud: expected.aud,
    jti: '0195508e-4c00-7a61-8d3f-2b9e60c4a715',
    iat,
    exp: iat + 30 * DAY,
    entitlement_id: '01945d2a-9800-7c14-b2e7-61f0a83d5c92',
    game: expected.game,
    kind: 'purchase',
    install_id: expected.install_id,
  };
  const part = (value: object | string): string =>
    utf8(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
  const header = (kid: string, alg = 'RS256') => ({ alg, typ: 'licence+jwt', kid });
  /** The first two parts, and a signature over them. */
  const token = (
    head: object,
    body: object | string,
    signature: (input: Buffer) => Buffer,
  ): string[] => {
    const parts = [part(head), part(body)];
    return [...parts, signature(utf8(parts.join('.'))).toString('base64url')];
  };
  const by = (signer: Signer) => (input: Buffer) => rs256(input, signer);
  const good = token(header(current.kid), claims, by(current));
  const [goodHeader = '', goodPayload = '', goodSignature = ''] = good;
  const payload = Buffer.from(goodPayload, 'base64url');
  const signature = Buffer.from(goodSignature, 'base64url');
  const valid = (name: string, body: object, signer = current): TokenCase => ({
    name,
    jwt_parts: token(header(signer.kid), body, by(signer)),
    accept: true,
    claims: body,
  });
  const bad = (name: string, reason: string, jwt_parts: string[]): TokenCase => ({
    name,
    jwt_parts,
    accept: false,
    reason,
  });
  const signed = (body: object | string) => token(header(current.kid), body, by(current));
  const { exp: _exp, ...noExpiry } = claims;
  const { kid: _kid, ...noKid } = header(current.kid);

  return [
    valid('a purchase, signed by the current key', claims),
    valid('signed by the next key', claims, next),
    valid('a creator licence', { ...claims, kind: 'creator' }),
    valid('a playtest licence', { ...claims, kind: 'playtest' }),
    valid('a review licence', { ...claims, kind: 'review' }),
    valid('a claim this version does not know', { ...claims, future_claim: ['anything'] }),
    valid('one second left', { ...claims, exp: now + 1 }),

    bad('one byte of the claims changed: the last digit of the expiry', 'bad_signature', [
      goodHeader,
      changed(payload, find(payload, `"exp":${claims.exp}`) + 15).toString('base64url'),
      goodSignature,
    ]),
    bad('one byte of the claims changed: the install', 'bad_signature', [
      goodHeader,
      changed(payload, find(payload, expected.install_id)).toString('base64url'),
      goodSignature,
    ]),
    bad('one byte of the signature changed: the first', 'bad_signature', [
      goodHeader,
      goodPayload,
      changed(signature, 0).toString('base64url'),
    ]),
    bad('one byte of the signature changed: the last', 'bad_signature', [
      goodHeader,
      goodPayload,
      changed(signature, signature.length - 1).toString('base64url'),
    ]),
    bad('the header written out again with other spacing', 'bad_signature', [
      utf8(JSON.stringify(header(current.kid), null, 1)).toString('base64url'),
      goodPayload,
      goodSignature,
    ]),
    bad('the claims written out again with other spacing', 'bad_signature', [
      goodHeader,
      utf8(JSON.stringify(claims, null, 1)).toString('base64url'),
      goodSignature,
    ]),
    bad('the signature of another token', 'bad_signature', [
      goodHeader,
      goodPayload,
      signed({ ...claims, kind: 'creator' })[2] ?? '',
    ]),
    bad(
      'signed by the current key, but names the next one',
      'bad_signature',
      token(header(next.kid), claims, by(current)),
    ),
    bad(
      'says RS256, but the signature is RSA-PSS',
      'bad_signature',
      token(header(current.kid), claims, (input) =>
        sign('sha256', input, {
          key: current.privateKey,
          padding: constants.RSA_PKCS1_PSS_PADDING,
          saltLength: 0,
        }),
      ),
    ),

    bad('alg none, with no signature', 'wrong_algorithm', [
      part(header(current.kid, 'none')),
      goodPayload,
      '',
    ]),
    bad('alg none, with the signature left on', 'wrong_algorithm', [
      part(header(current.kid, 'none')),
      goodPayload,
      goodSignature,
    ]),
    bad(
      'alg none in other letters',
      'wrong_algorithm',
      token(header(current.kid, 'nOnE'), claims, () => Buffer.alloc(0)),
    ),
    bad(
      'HS256 with the public key file as the secret',
      'wrong_algorithm',
      token(header(current.kid, 'HS256'), claims, (input) =>
        createHmac('sha256', current.pem).update(input).digest(),
      ),
    ),
    bad(
      'HS256 with the bytes of the public key as the secret',
      'wrong_algorithm',
      token(header(current.kid, 'HS256'), claims, (input) =>
        createHmac(
          'sha256',
          createPublicKey(current.privateKey).export({ type: 'spki', format: 'der' }),
        )
          .update(input)
          .digest(),
      ),
    ),
    bad(
      'RS512 by the right key',
      'wrong_algorithm',
      token(header(current.kid, 'RS512'), claims, (input) =>
        sign('sha512', input, current.privateKey),
      ),
    ),
    bad(
      'no alg at all',
      'wrong_algorithm',
      token({ typ: 'licence+jwt', kid: current.kid }, claims, by(current)),
    ),

    bad(
      'signed by a key no build ships with',
      'unknown_key',
      token(header(unknown.kid), claims, by(unknown)),
    ),
    bad(
      'signed by the release key, which signs no licences',
      'unknown_key',
      token(header(release.kid), claims, by(release)),
    ),
    bad('names no key', 'malformed', token(noKid, claims, by(current))),
    bad(
      'another kind of token by the same key',
      'malformed',
      token({ ...header(current.kid), typ: 'JWT' }, claims, by(current)),
    ),

    bad('expires at this very second', 'expired', signed({ ...claims, exp: now })),
    bad('expired yesterday', 'expired', signed({ ...claims, iat: now - 31 * DAY, exp: now - DAY })),
    bad('from another issuer', 'wrong_issuer', signed({ ...claims, iss: 'streamerpay-staging' })),
    bad('for another audience', 'wrong_audience', signed({ ...claims, aud: 'streamerpay-web' })),
    bad('for another game', 'wrong_game', signed({ ...claims, game: 'cozy' })),
    bad(
      'for another install',
      'wrong_install',
      signed({ ...claims, install_id: '2b8e5f14-6a09-4d73-b1c8-93e7f0a2d456' }),
    ),
    bad('has no expiry', 'malformed', signed(noExpiry)),
    bad('the expiry is text', 'malformed', signed({ ...claims, exp: String(claims.exp) })),
    bad('signed, but the claims are not JSON', 'malformed', signed('not JSON')),
    bad('has only two parts', 'malformed', [goodHeader, goodPayload]),
    bad('has a fourth part', 'malformed', [...good, goodSignature]),
  ];
}
