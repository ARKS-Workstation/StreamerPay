import {
  constants,
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
  type JsonWebKey,
  type KeyObject,
} from 'node:crypto';
import { inspect } from 'node:util';

/**
 * The company's signing keys (plan 8.3, 8.4, P12). A release key signs update manifests and stays
 * offline. A licence key signs licence tokens on the server. Both are RSA-3072 and sign with
 * RSASSA-PKCS1-v1_5 and SHA-256 (RS256), which all three engines can check. Every signature names
 * its key by ID, and the games ship with the current and the next public key of each kind.
 */
export type SigningPurpose = 'release' | 'licence';

export const SIGNING_PURPOSES = ['release', 'licence'] as const satisfies SigningPurpose[];

export const SIGNING_KEY_BITS = 3072;

/**
 * `current` signs now, `next` takes over at the next rotation, and `former` no longer signs, but
 * what it signed is still accepted. The games ship with the first two.
 */
export type KeySlot = 'current' | 'next' | 'former';

/** A public key as `packages/config/signing-keys.json` lists it: the JWK numbers, and its ID. */
export interface PublicSigningKey {
  kid: string;
  slot: KeySlot;
  /** The modulus and exponent, base64url as in a JWK. */
  n: string;
  e: string;
}

export type PublicSigningKeys = Record<SigningPurpose, readonly PublicSigningKey[]>;

export class SigningKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SigningKeyError';
  }
}

const RS256 = { padding: constants.RSA_PKCS1_PADDING } as const;
const KEY_ID = /^[A-Za-z0-9_.-]{1,64}$/;

/** The SHA-256 of a public key (its SubjectPublicKeyInfo), in hex: what founders compare aloud. */
export const keyFingerprint = (key: KeyObject): string =>
  createHash('sha256').update(publicDer(key)).digest('hex');

/** A key's ID comes from the key itself, so an ID can never be on the wrong key. */
export const signingKeyId = (purpose: SigningPurpose, key: KeyObject): string =>
  `${purpose}-${keyFingerprint(key).slice(0, 12)}`;

function publicDer(key: KeyObject): Buffer {
  const half = key.type === 'private' ? createPublicKey(key) : key;
  return half.export({ type: 'spki', format: 'der' });
}

/** A private key with its ID. It prints as its ID, so it cannot leak through a log line. */
export class SigningKey {
  readonly kid: string;
  readonly publicKey: KeyObject;
  readonly #key: KeyObject;

  constructor(kid: string, privateKey: KeyObject) {
    if (!KEY_ID.test(kid)) throw new SigningKeyError('A key ID is 1 to 64 of A-Z a-z 0-9 _ . -');
    if (privateKey.type !== 'private') throw new SigningKeyError(`${kid} is not a private key`);
    requireRsa(kid, privateKey);
    this.kid = kid;
    this.publicKey = createPublicKey(privateKey);
    this.#key = privateKey;
  }

  /** Signs exactly these bytes: RSASSA-PKCS1-v1_5 with SHA-256. */
  sign(bytes: Buffer): Buffer {
    return sign('sha256', bytes, { key: this.#key, ...RS256 });
  }

  toJSON(): string {
    return `[SigningKey ${this.kid}]`;
  }

  [inspect.custom](): string {
    return this.toJSON();
  }

  toString(): string {
    return this.toJSON();
  }
}

/** The public keys one kind of signature is checked against, by ID. */
export class TrustedKeys {
  readonly #keys: ReadonlyMap<string, KeyObject>;

  constructor(keys: Iterable<{ kid: string; publicKey: KeyObject }>) {
    const trusted = new Map<string, KeyObject>();
    for (const { kid, publicKey } of keys) {
      if (trusted.has(kid)) throw new SigningKeyError(`${kid} is listed twice`);
      if (publicKey.type !== 'public') throw new SigningKeyError(`${kid} is not a public key`);
      requireRsa(kid, publicKey);
      trusted.set(kid, publicKey);
    }
    this.#keys = trusted;
  }

  has(kid: string): boolean {
    return this.#keys.has(kid);
  }

  get kids(): string[] {
    return [...this.#keys.keys()];
  }

  /** Whether the named key made this signature over exactly these bytes. */
  verify(kid: string, bytes: Buffer, signature: Buffer): boolean {
    const key = this.#keys.get(kid);
    return key ? verify('sha256', bytes, { key, ...RS256 }, signature) : false;
  }
}

function requireRsa(kid: string, key: KeyObject): void {
  const { modulusLength, publicExponent } = key.asymmetricKeyDetails ?? {};
  if (key.asymmetricKeyType !== 'rsa' || modulusLength !== SIGNING_KEY_BITS) {
    throw new SigningKeyError(`${kid} is not an RSA-${SIGNING_KEY_BITS} key`);
  }
  if (publicExponent !== 65_537n) throw new SigningKeyError(`${kid} has an unusual exponent`);
}

/** The public half of a key, as the key list holds it. */
export function publicSigningKey(kid: string, slot: KeySlot, key: KeyObject): PublicSigningKey {
  const half = key.type === 'private' ? createPublicKey(key) : key;
  const { n = '', e = '' } = half.export({ format: 'jwk' });
  return { kid, slot, n, e };
}

/** A public key read from the list, ready to check signatures with. */
export interface ListedKey {
  kid: string;
  slot: KeySlot;
  publicKey: KeyObject;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isSlot = (value: unknown): value is KeySlot =>
  value === 'current' || value === 'next' || value === 'former';

/**
 * Reads the list of the company's public keys (`packages/config/signing-keys.json`), and refuses one
 * with a mistake in it: an ID that is not its key's own, a key of another size, two current keys of
 * a kind, or one key in two places.
 */
export function readPublicKeys(list: unknown): Record<SigningPurpose, ListedKey[]> {
  const seen = new Map<string, string>();
  const read = (purpose: SigningPurpose): ListedKey[] => {
    const entries = isRecord(list) ? list[purpose] : undefined;
    if (!Array.isArray(entries)) {
      throw new SigningKeyError(`The key list has no ${purpose} keys, not even an empty list`);
    }
    const slots = new Set<KeySlot>();
    return entries.map((entry: unknown) => {
      const { kid, slot, n, e } = isRecord(entry) ? entry : {};
      if (typeof kid !== 'string' || typeof n !== 'string' || typeof e !== 'string') {
        throw new SigningKeyError(`A ${purpose} key needs its kid, n and e`);
      }
      if (!isSlot(slot)) throw new SigningKeyError(`${kid} is not current, next or former`);
      if (slot !== 'former' && slots.has(slot)) {
        throw new SigningKeyError(`There are two ${slot} ${purpose} keys`);
      }
      slots.add(slot);
      const publicKey = fromJwk(kid, { kty: 'RSA', n, e });
      requireRsa(kid, publicKey);
      if (signingKeyId(purpose, publicKey) !== kid) {
        throw new SigningKeyError(`${kid} is not the ID of its key`);
      }
      const fingerprint = keyFingerprint(publicKey);
      const twin = seen.get(fingerprint);
      if (twin) throw new SigningKeyError(`${kid} and ${twin} are the same key`);
      seen.set(fingerprint, kid);
      return { kid, slot, publicKey };
    });
  };
  return { release: read('release'), licence: read('licence') };
}

function fromJwk(kid: string, jwk: JsonWebKey): KeyObject {
  try {
    return createPublicKey({ key: jwk, format: 'jwk' });
  } catch {
    throw new SigningKeyError(`${kid} is not a readable RSA key`);
  }
}

/** The published test keys of `sdks/conformance/vectors` have IDs that start like this. */
export const TEST_KEY_PREFIX = 'TEST-';

/** A private key as the environment holds it: `<key ID>:<base64 of its PKCS#8 bytes>`. */
export const formatSigningKey = (kid: string, privateKey: KeyObject): string =>
  `${kid}:${privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')}`;

/**
 * Reads a private key from the environment. The ID must be the key's own; a published test key is
 * taken only where `allowTestKeys` says so. An error names the variable, never its value.
 */
export function parseSigningKey(
  value: string,
  {
    name,
    purpose,
    allowTestKeys = false,
  }: { name: string; purpose: SigningPurpose; allowTestKeys?: boolean },
): SigningKey {
  const [, kid = '', body = ''] =
    /^([A-Za-z0-9_.-]{1,64}):([A-Za-z0-9+/]+={0,2})$/.exec(value) ?? [];
  if (!kid) throw new SigningKeyError(`${name} is not <key ID>:<base64 key>`);
  const key = readPrivateKey(name, body);
  if (kid.startsWith(TEST_KEY_PREFIX)) {
    if (!allowTestKeys) throw new SigningKeyError(`${name} holds a published test key`);
  } else if (signingKeyId(purpose, key) !== kid) {
    throw new SigningKeyError(`${name} does not hold the ${purpose} key its ID names`);
  }
  return new SigningKey(kid, key);
}

function readPrivateKey(name: string, base64: string): KeyObject {
  try {
    return createPrivateKey({ key: Buffer.from(base64, 'base64'), format: 'der', type: 'pkcs8' });
  } catch {
    // The library's own message could quote the input.
    throw new SigningKeyError(`${name} does not hold a readable PKCS#8 key`);
  }
}
