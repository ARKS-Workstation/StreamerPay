import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { isIP } from 'node:net';
import { inspect } from 'node:util';

import { compactField, ibanOf } from './bank-fields';

/**
 * Keyed hashes and sealing (plan 3.6, 4, 7.4, 10.6). IP addresses and bank-account numbers are
 * stored only as HMAC-SHA-256 hashes with their key version; bank details and reply bodies only as
 * AES-256-GCM ciphertext with its key version. Keys come only from the environment, never from the
 * database, and a keyring never prints its keys.
 */

/** The environment variables that hold the keys: `<version>:<base64 key>` entries, comma-separated. */
export const KEY_ENV = {
  /** IP-address hashes; rotated monthly, the previous key kept for the 30-day comparisons (10.6, 13). */
  ipHash: 'IP_HASH_KEYS',
  /** Bank-account hashes for duplicate and identity checks (7.4, 12.3). */
  accountHash: 'ACCOUNT_HASH_KEYS',
  /** AES-256-GCM keys for bank details and reply bodies (7.4, 11.3). */
  sealing: 'SEALING_KEYS',
} as const;

const HMAC_MIN_BYTES = 32;
const AES_KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MAX_VERSION = 32_767; // stored in smallint columns

export class KeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeyError';
  }
}

/** A set of versioned keys; the highest version is current, the others only verify or decrypt. */
export class Keyring {
  readonly #keys: ReadonlyMap<number, Buffer>;
  readonly current: number;
  readonly versions: readonly number[];

  constructor(keys: ReadonlyMap<number, Buffer>) {
    if (keys.size === 0) throw new KeyError('A keyring needs at least one key');
    this.#keys = keys;
    this.versions = [...keys.keys()].sort((a, b) => b - a);
    this.current = this.versions[0] as number;
  }

  /** The key for a version; throws for a version this keyring no longer holds. */
  key(version: number): Buffer {
    const key = this.#keys.get(version);
    if (!key) throw new KeyError(`No key with version ${version}`);
    return key;
  }

  // A keyring is never serialized or printed with its keys, whatever logs it.
  toJSON(): string {
    return `[Keyring versions ${this.versions.join(',')}]`;
  }

  [inspect.custom](): string {
    return this.toJSON();
  }

  toString(): string {
    return this.toJSON();
  }
}

/** Parses `<version>:<base64 key>,...`, checking each key's length. */
export function parseKeyring(
  value: string,
  keyBytes: { min: number; max: number },
  name: string,
): Keyring {
  const keys = new Map<number, Buffer>();
  for (const entry of value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)) {
    const match = /^(\d+):([A-Za-z0-9+/_-]+={0,2})$/.exec(entry);
    if (!match) throw new KeyError(`${name} has an entry that is not <version>:<base64 key>`);
    const version = Number(match[1]);
    if (!Number.isInteger(version) || version < 1 || version > MAX_VERSION) {
      throw new KeyError(`${name} has a key version outside 1-${MAX_VERSION}`);
    }
    if (keys.has(version)) throw new KeyError(`${name} lists version ${version} twice`);
    const key = Buffer.from(match[2] as string, 'base64');
    if (key.length < keyBytes.min || key.length > keyBytes.max) {
      throw new KeyError(
        `${name} version ${version} must be ${keyBytes.min === keyBytes.max ? keyBytes.min : `at least ${keyBytes.min}`} bytes`,
      );
    }
    // A key must look random: an all-zero or repeating key is a configuration mistake.
    if (new Set(key).size < 16)
      throw new KeyError(`${name} version ${version} is not a random key`);
    keys.set(version, key);
  }
  return new Keyring(keys);
}

export interface Keyrings {
  ipHash: Keyring;
  accountHash: Keyring;
  sealing: Keyring;
}

/** Reads every keyring from the environment. Error messages name the variable, never its value. */
export function loadKeyrings(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Keyrings {
  const read = (name: string): string => {
    const value = env[name];
    if (!value) throw new KeyError(`${name} is not set`);
    return value;
  };
  const hmac = { min: HMAC_MIN_BYTES, max: 64 };
  return {
    ipHash: parseKeyring(read(KEY_ENV.ipHash), hmac, KEY_ENV.ipHash),
    accountHash: parseKeyring(read(KEY_ENV.accountHash), hmac, KEY_ENV.accountHash),
    sealing: parseKeyring(
      read(KEY_ENV.sealing),
      { min: AES_KEY_BYTES, max: AES_KEY_BYTES },
      KEY_ENV.sealing,
    ),
  };
}

/** A new random key in the environment format, for rotation: `<version>:<base64>`. */
export function generateKeyEntry(version: number): string {
  return `${version}:${randomBytes(AES_KEY_BYTES).toString('base64')}`;
}

// ---------------------------------------------------------------------------------------------
// Keyed hashes

export interface KeyedHash {
  /** 64 lowercase hex characters, as the database CHECKs expect. */
  hash: string;
  keyVersion: number;
}

/**
 * The canonical text of an IP address, so one address always hashes the same: IPv4 dotted decimal,
 * IPv6 compressed lowercase, an IPv4-mapped IPv6 address as IPv4, without a zone index.
 */
export function canonicalIp(ip: string): string {
  const bare = ip.trim().replace(/%.*$/, '');
  if (isIP(bare) === 4) return bare;
  if (isIP(bare) !== 6) throw new KeyError('Not an IP address');
  const compressed = new URL(`http://[${bare}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(compressed);
  if (mapped) {
    const high = parseInt(mapped[1] as string, 16);
    const low = parseInt(mapped[2] as string, 16);
    return [high >> 8, high & 255, low >> 8, low & 255].join('.');
  }
  return compressed;
}

/**
 * A bank account as entered: an IBAN, or a domestic number with its country and bank identifier
 * (routing number, sort code, bank code), because a domestic number is unique only within its bank.
 */
export type BankAccount = { iban: string } | { country: string; bankId: string; number: string };

/**
 * An IBAN in electronic form: capitals, no separators, without the paper-format "IBAN" prefix, and
 * with a valid ISO 13616 check (mod 97), so a typo is refused rather than hashed.
 */
export function canonicalIban(iban: string): string {
  const canonical = ibanOf(iban);
  if (!canonical) throw new KeyError('Not a valid IBAN');
  return canonical;
}

/** The canonical text a bank account is hashed as, so one account always hashes the same. */
export function canonicalBankAccount(account: BankAccount): string {
  if ('iban' in account) return `iban|${canonicalIban(account.iban)}`;
  const country = account.country.trim().toUpperCase();
  const bankId = compactField(account.bankId);
  const number = compactField(account.number);
  if (
    !/^[A-Z]{2}$/.test(country) ||
    !/^[A-Z0-9]{1,20}$/.test(bankId) ||
    !/^[A-Z0-9]{4,34}$/.test(number)
  ) {
    throw new KeyError('Not a bank account');
  }
  return `${country}|${bankId}|${number}`;
}

function hmacHex(key: Buffer, purpose: string, value: string): string {
  // The purpose separates domains, so an IP and an account number never share a hash.
  return createHmac('sha256', key).update(`${purpose}\u0000${value}`).digest('hex');
}

/** Hashes under the current key; store both the hash and its key version. */
function hashWith(keyring: Keyring, purpose: string, value: string): KeyedHash {
  return {
    hash: hmacHex(keyring.key(keyring.current), purpose, value),
    keyVersion: keyring.current,
  };
}

/** The hash under every key still held (current and previous), to match rows hashed last month. */
function candidatesWith(keyring: Keyring, purpose: string, value: string): KeyedHash[] {
  return keyring.versions.map((version) => ({
    hash: hmacHex(keyring.key(version), purpose, value),
    keyVersion: version,
  }));
}

function matchesWith(keyring: Keyring, purpose: string, value: string, stored: KeyedHash): boolean {
  if (!keyring.versions.includes(stored.keyVersion)) return false;
  const expected = Buffer.from(hmacHex(keyring.key(stored.keyVersion), purpose, value), 'hex');
  const actual = Buffer.from(stored.hash, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * What we keep of an address: a hash of all of an IPv4 address, and of the /64 of an IPv6 one
 * (`rateLimitIpBucket`). A computer gives itself another address in there every day or so, and a home has
 * one /64 as it has one IPv4 address.
 */
export const hashIp = (keyring: Keyring, ip: string): KeyedHash =>
  hashWith(keyring, 'ip', rateLimitIpBucket(ip));
export const ipHashCandidates = (keyring: Keyring, ip: string): KeyedHash[] =>
  candidatesWith(keyring, 'ip', rateLimitIpBucket(ip));
export const ipMatches = (keyring: Keyring, ip: string, stored: KeyedHash): boolean =>
  matchesWith(keyring, 'ip', rateLimitIpBucket(ip), stored);

export const hashAccount = (keyring: Keyring, account: BankAccount): KeyedHash =>
  hashWith(keyring, 'account', canonicalBankAccount(account));
export const accountHashCandidates = (keyring: Keyring, account: BankAccount): KeyedHash[] =>
  candidatesWith(keyring, 'account', canonicalBankAccount(account));
export const accountMatches = (
  keyring: Keyring,
  account: BankAccount,
  stored: KeyedHash,
): boolean => matchesWith(keyring, 'account', canonicalBankAccount(account), stored);

/** The other two hashes of a bank account, from the texts that `payouts.ts` makes of it. */
export const hashDetails = (keyring: Keyring, details: string): KeyedHash =>
  hashWith(keyring, 'bank_details', details);
export const detailsMatch = (keyring: Keyring, details: string, stored: KeyedHash): boolean =>
  matchesWith(keyring, 'bank_details', details, stored);
export const hashAccountEnd = (keyring: Keyring, end: string): KeyedHash =>
  hashWith(keyring, 'account_end', end);

/**
 * What we keep of a bank file once it is gone: enough to tell that a file is the same one. Keyed,
 * because a file with a single transfer has only an account number in it that nobody else can see, and
 * a plain hash could be tried against every number there is.
 */
export const hashBankFile = (keyring: Keyring, content: string): KeyedHash =>
  hashWith(keyring, 'bank_file', content);
export const bankFileMatches = (keyring: Keyring, content: string, stored: KeyedHash): boolean =>
  matchesWith(keyring, 'bank_file', content, stored);

/** A simplified address (`normalizeEmail`) that we may no longer keep, and have to know again. */
export const hashAddress = (keyring: Keyring, address: string): KeyedHash =>
  hashWith(keyring, 'address', address);
export const addressHashCandidates = (keyring: Keyring, address: string): KeyedHash[] =>
  candidatesWith(keyring, 'address', address);

/**
 * The network that counts as one client, for a per-IP rate limit and for `hashIp`: an IPv4 address on its
 * own, an IPv6 address by its /64. Any ordinary IPv6 host can use every address in its /64, so counting each
 * address apart would let one host start afresh with every request.
 */
export function rateLimitIpBucket(ip: string): string {
  const canonical = canonicalIp(ip);
  if (isIP(canonical) === 4) return canonical;
  const [head = '', tail] = canonical.split('::');
  const front = head === '' ? [] : head.split(':');
  const back = tail === undefined || tail === '' ? [] : tail.split(':');
  const groups =
    tail === undefined
      ? front
      : [...front, ...Array<string>(8 - front.length - back.length).fill('0'), ...back];
  return `${groups
    .slice(0, 4)
    .map((group) => parseInt(group, 16).toString(16))
    .join(':')}::/64`;
}

/**
 * The keyed hash a rate-limit bucket stores for its subject (plan 3.10): an IP (by its bucket,
 * rateLimitIpBucket, when it is one) or an account, email or device code, under the current
 * IP-hash key. Buckets live a day, so only the current key is ever needed.
 */
export function rateLimitHash(keyring: Keyring, scope: 'ip' | 'account', value: string): string {
  const subject =
    scope === 'ip' && isIP(value.replace(/%.*$/, '').trim()) !== 0
      ? rateLimitIpBucket(value)
      : value;
  return hmacHex(keyring.key(keyring.current), `rate-limit-${scope}`, subject);
}

// ---------------------------------------------------------------------------------------------
// Secrets that are made again

/**
 * 32 bytes that nobody can guess without the key, and that are the same whenever they are asked for:
 * for a secret that its owner may see again and that the database must not hold. `purpose` keeps two
 * uses of one key apart.
 */
export const deriveSecret = (
  keyring: Keyring,
  purpose: string,
  value: string,
  version: number = keyring.current,
): Buffer => Buffer.from(hmacHex(keyring.key(version), purpose, value), 'hex');

// ---------------------------------------------------------------------------------------------
// Sealing

export interface Sealed {
  /** nonce (12 bytes) || ciphertext || tag (16 bytes), as the bytea columns store it. */
  ciphertext: Buffer;
  keyVersion: number;
}

/**
 * Encrypts under the current key with AES-256-GCM. `context` (for example `bank_details:<creator
 * id>:<version>` or `reply:<id>`) is bound as associated data, so a ciphertext cannot be moved to
 * another row and still open.
 */
export function seal(keyring: Keyring, plaintext: Buffer | string, context: string): Sealed {
  // An empty value seals to 28 bytes, which open() and the database columns refuse.
  if (Buffer.byteLength(plaintext) === 0) throw new KeyError('Nothing to seal');
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', keyring.key(keyring.current), nonce);
  cipher.setAAD(Buffer.from(context, 'utf8'));
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    ciphertext: Buffer.concat([nonce, body, cipher.getAuthTag()]),
    keyVersion: keyring.current,
  };
}

/** Decrypts with the stored key version; throws on any tampering, a wrong context or a dropped key. */
export function open(keyring: Keyring, sealed: Sealed, context: string): Buffer {
  const { ciphertext } = sealed;
  if (ciphertext.length < NONCE_BYTES + TAG_BYTES + 1)
    throw new KeyError('Sealed value is too short');
  const decipher = createDecipheriv(
    'aes-256-gcm',
    keyring.key(sealed.keyVersion),
    ciphertext.subarray(0, NONCE_BYTES),
  );
  decipher.setAAD(Buffer.from(context, 'utf8'));
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - TAG_BYTES));
  try {
    return Buffer.concat([
      decipher.update(ciphertext.subarray(NONCE_BYTES, ciphertext.length - TAG_BYTES)),
      decipher.final(),
    ]);
  } catch {
    throw new KeyError('Sealed value failed authentication');
  }
}
