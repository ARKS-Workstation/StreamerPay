import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

import type { Keyring } from './keys';

/**
 * The 6-digit code a buyer signs in with (plan 6.1 step 2, 3.10, P5). It comes from its row's ID and
 * the sealing key, so the worker can write it in the email again on every try, while the database
 * holds only a hash that takes the same key. There are a million codes: a plain hash of one is no
 * secret, since it is found by trying them all.
 */
const PURPOSE = 'sign-in-code:v1';
const DIGITS = 6;

const secretWith = (key: Buffer, id: string): Buffer =>
  Buffer.from(hkdfSync('sha256', key, id, PURPOSE, 32));

/** 48 random bits, so that no code is likelier than another by more than one in 280 million. */
const codeOf = (secret: Buffer): string =>
  String(secret.readUIntBE(0, 6) % 10 ** DIGITS).padStart(DIGITS, '0');

const hashOf = (secret: Buffer, code: string): Buffer =>
  createHmac('sha256', secret).update(code).digest();

/** Which key a stored hash was made with, for this row and this code; null when with none of ours. */
function secretOf(
  keyring: Keyring,
  { id, codeHash }: { id: string; codeHash: string },
  codeFor: (secret: Buffer) => string,
): Buffer | null {
  const stored = Buffer.from(codeHash, 'hex');
  for (const version of keyring.versions) {
    const secret = secretWith(keyring.key(version), id);
    const hash = hashOf(secret, codeFor(secret));
    if (stored.length === hash.length && timingSafeEqual(stored, hash)) return secret;
  }
  return null;
}

/** What a new code's row stores of it. */
export function newSignInCodeHash(keyring: Keyring, id: string): string {
  const secret = secretWith(keyring.key(keyring.current), id);
  return hashOf(secret, codeOf(secret)).toString('hex');
}

/** The code of a row, made again for its email. Null when the key it was made with is gone. */
export function signInCode(keyring: Keyring, row: { id: string; codeHash: string }): string | null {
  const secret = secretOf(keyring, row, codeOf);
  return secret && codeOf(secret);
}

/** Whether what somebody typed is the code of a row. Spaces do not count, nor does a hyphen. */
export function isSignInCode(
  keyring: Keyring,
  row: { id: string; codeHash: string },
  typed: string,
): boolean {
  const code = readSignInCode(typed);
  return code !== null && secretOf(keyring, row, () => code) !== null;
}

/** The six digits in what somebody typed or pasted ("482 913"), or null when it cannot be a code. */
export function readSignInCode(typed: string): string | null {
  const digits = typed.replace(/[\s-]/g, '');
  return new RegExp(`^\\d{${DIGITS}}$`).test(digits) ? digits : null;
}
