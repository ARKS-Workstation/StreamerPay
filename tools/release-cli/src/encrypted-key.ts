import {
  createCipheriv,
  createPrivateKey,
  randomBytes,
  scryptSync,
  type KeyObject,
} from 'node:crypto';

/**
 * Private keys on a founder's machine or stick (plan 3.9, 8.4, P12): the standard encrypted PKCS#8
 * file (RFC 5958, PBES2 of RFC 8018), so OpenSSL and any other tool can open it in ten years' time.
 * The passphrase goes through scrypt (RFC 7914), which makes guessing slow, and the key is encrypted
 * with AES-256-CBC. Node can read such a file but writes only a much weaker derivation, so the
 * wrapping is built here.
 */

/** As strong as OpenSSL opens without extra options: it allows scrypt 32 MiB of memory. */
const SCRYPT = { N: 16_384, r: 8, p: 5 } as const;
const SALT_BYTES = 16;
const IV_BYTES = 16;
const KEY_BYTES = 32;

// Object identifiers, already encoded.
const PBES2 = Buffer.from('06092a864886f70d01050d', 'hex'); // 1.2.840.113549.1.5.13
const SCRYPT_KDF = Buffer.from('06092b06010401da47040b', 'hex'); // 1.3.6.1.4.1.11591.4.11
const AES_256_CBC = Buffer.from('060960864801650304012a', 'hex'); // 2.16.840.1.101.3.4.1.42

function der(tag: number, ...parts: Buffer[]): Buffer {
  const content = Buffer.concat(parts);
  let length = Buffer.from([content.length]);
  if (content.length >= 0x80) {
    const hex = content.length.toString(16);
    const bytes = Buffer.from(hex.length % 2 === 0 ? hex : `0${hex}`, 'hex');
    length = Buffer.concat([Buffer.from([0x80 | bytes.length]), bytes]);
  }
  return Buffer.concat([Buffer.from([tag]), length, content]);
}
const sequence = (...parts: Buffer[]) => der(0x30, ...parts);
const octets = (bytes: Buffer) => der(0x04, bytes);
/** A positive whole number, with a leading zero byte where the first bit would read as a sign. */
function integer(value: number): Buffer {
  const hex = value.toString(16);
  const bytes = Buffer.from(hex.length % 2 === 0 ? hex : `0${hex}`, 'hex');
  return der(0x02, ...((bytes[0] ?? 0) >= 0x80 ? [Buffer.from([0])] : []), bytes);
}

const LABEL = 'ENCRYPTED PRIVATE KEY';

/** The key as an encrypted PKCS#8 PEM file. */
export function encryptPrivateKey(key: KeyObject, passphrase: string): string {
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(
    'aes-256-cbc',
    scryptSync(passphrase, salt, KEY_BYTES, { ...SCRYPT, maxmem: 64 * 1024 * 1024 }),
    iv,
  );
  const encrypted = Buffer.concat([
    cipher.update(key.export({ type: 'pkcs8', format: 'der' })),
    cipher.final(),
  ]);
  const derivation = sequence(
    SCRYPT_KDF,
    sequence(octets(salt), integer(SCRYPT.N), integer(SCRYPT.r), integer(SCRYPT.p)),
  );
  const file = sequence(
    sequence(PBES2, sequence(derivation, sequence(AES_256_CBC, octets(iv)))),
    octets(encrypted),
  );
  const lines = file.toString('base64').match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${LABEL}-----\n${lines.join('\n')}\n-----END ${LABEL}-----\n`;
}

/** Opens an encrypted key file; null when the passphrase is wrong or the file is damaged. */
export function decryptPrivateKey(pem: string, passphrase: string): KeyObject | null {
  // Anything else, such as a key that is not encrypted at all, would open with any passphrase.
  if (!pem.includes(`-----BEGIN ${LABEL}-----`)) return null;
  try {
    return createPrivateKey({ key: pem, format: 'pem', passphrase });
  } catch {
    return null;
  }
}
