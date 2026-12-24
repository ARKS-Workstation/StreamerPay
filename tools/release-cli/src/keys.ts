import { createPublicKey, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';

import {
  formatSigningKey,
  keyFingerprint,
  publicSigningKey,
  SIGNING_KEY_BITS,
  SIGNING_PURPOSES,
  SigningKey,
  signingKeyId,
  TrustedKeys,
  type PublicSigningKey,
  type SigningPurpose,
} from '@sp/domain';

import { decryptPrivateKey, encryptPrivateKey } from './encrypted-key';

/** Something the person at the keyboard can put right. The message says what. */
export class CommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CommandError';
  }
}

export const PASSPHRASE_MIN = 20;

/** What is wrong with a passphrase, or null. */
export function passphraseProblem(passphrase: string): string | null {
  if (!/^[\x20-\x7e]*$/.test(passphrase)) {
    return 'Use only letters, digits, spaces and punctuation that every keyboard has.';
  }
  if (passphrase.length < PASSPHRASE_MIN) {
    return `Use at least ${PASSPHRASE_MIN} characters. Six random words work well.`;
  }
  return null;
}

/** The slot a new pair of keys is made for (docs/key-ceremony.md). */
export type NewKeySlot = 'current' | 'next';

export interface GeneratedKey {
  purpose: SigningPurpose;
  kid: string;
  fingerprint: string;
  /** The encrypted private key. */
  file: string;
}

export interface GeneratedKeys {
  dir: string;
  keys: GeneratedKey[];
  /** The public halves, in the form of `packages/config/signing-keys.json`. */
  publicFile: string;
}

/**
 * Makes one release key and one licence key (RSA-3072), each with its ID, and writes them encrypted
 * into an empty folder outside every repository. Each file is read back and proved to sign before
 * this returns; if anything fails, nothing is left behind.
 */
export async function generateKeys(input: {
  dir: string;
  slot: NewKeySlot;
  passphrase: string;
}): Promise<GeneratedKeys> {
  const problem = passphraseProblem(input.passphrase);
  if (problem) throw new CommandError(problem);
  const dir = resolve(input.dir);
  await checkKeyFolder(dir);
  await mkdir(dir, { recursive: true, mode: 0o700 });

  const written: string[] = [];
  const write = async (name: string, text: string, mode: number): Promise<string> => {
    const file = join(dir, name);
    written.push(file);
    await writeFile(file, text, { flag: 'wx', mode });
    return file;
  };
  try {
    const keys: GeneratedKey[] = [];
    const listed = {} as Record<SigningPurpose, PublicSigningKey[]>;
    for (const purpose of SIGNING_PURPOSES) {
      const { privateKey } = generateKeyPairSync('rsa', { modulusLength: SIGNING_KEY_BITS });
      const kid = signingKeyId(purpose, privateKey);
      const file = await write(
        `${kid}.private.pem`,
        encryptPrivateKey(privateKey, input.passphrase),
        0o600,
      );
      const opened = await openKeyFile(file, input.passphrase);
      if (opened.kid !== kid) throw new Error(`${file} does not hold the key just made`);
      keys.push({ purpose, kid, fingerprint: opened.fingerprint, file });
      listed[purpose] = [publicSigningKey(kid, input.slot, privateKey)];
    }
    const publicFile = await write(
      'public-keys.json',
      `${JSON.stringify(listed, null, 2)}\n`,
      0o644,
    );
    return { dir, keys, publicFile };
  } catch (error) {
    await Promise.all(written.map((file) => rm(file, { force: true })));
    throw error;
  }
}

/** Refuses a folder that keys may not go into: inside a repository, or with anything in it. */
export async function checkKeyFolder(dir: string): Promise<void> {
  const repository = repositoryAround(resolve(dir));
  if (repository) {
    throw new CommandError(
      `${dir} is inside the repository ${repository}. Keys are kept outside every repository.`,
    );
  }
  if (existsSync(dir) && (await readdir(dir)).length > 0) {
    throw new CommandError(`${dir} is not empty. Name a new folder, so no key is ever replaced.`);
  }
}

export interface OpenedKey extends GeneratedKey {
  privateKey: KeyObject;
}

/** Opens an encrypted key file and proves that it signs. Used on each copy, and before signing. */
export async function openKeyFile(file: string, passphrase: string): Promise<OpenedKey> {
  const pem = await readFile(file, 'utf8').catch(() => {
    throw new CommandError(`Cannot read ${file}.`);
  });
  const privateKey = decryptPrivateKey(pem, passphrase);
  if (!privateKey) {
    throw new CommandError(
      `${file} does not open. The passphrase is wrong, or this is not a whole key file.`,
    );
  }
  // Only the file's name says what the key is for: `release-...` or `licence-...`.
  const purpose = SIGNING_PURPOSES.find((name) =>
    basename(file).startsWith(`${signingKeyId(name, privateKey)}.`),
  );
  if (!purpose) {
    throw new CommandError(
      `${file} no longer has the name it was made with, so nothing says what its key is for.`,
    );
  }
  const kid = signingKeyId(purpose, privateKey);
  const message = randomBytes(32);
  const trusted = new TrustedKeys([{ kid, publicKey: createPublicKey(privateKey) }]);
  if (!trusted.verify(kid, message, new SigningKey(kid, privateKey).sign(message))) {
    throw new CommandError(`${file} opens, but what it signs does not verify.`);
  }
  return { purpose, kid, fingerprint: keyFingerprint(privateKey), file, privateKey };
}

/** The value of LICENCE_SIGNING_KEY for the api. A release key never goes to a server. */
export function licenceSecret(key: OpenedKey): string {
  if (key.purpose !== 'licence') {
    throw new CommandError(`${key.kid} is a release key. It never leaves the founders' copies.`);
  }
  return formatSigningKey(key.kid, key.privateKey);
}

/** The repository a folder is in or would be in, if any: this one, or any Git work tree. */
function repositoryAround(dir: string): string | null {
  const own = realpathSync(join(import.meta.dirname, '..', '..', '..'));
  // The folder may not exist yet: links are followed from the nearest parent that does.
  let existing = dir;
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  let at = join(realpathSync(existing), relative(existing, dir));
  for (;;) {
    if (at === own || existsSync(join(at, '.git'))) return at;
    const parent = dirname(at);
    if (parent === at) return null;
    at = parent;
  }
}
