import { NEW_ADDRESS_PATH } from './dashboard-paths';
import { isUuidv7 } from './ids';
import { open, seal, type Keyring } from './keys';

/**
 * The link that proves a creator's new address (Creator Terms 26.6): the email that carries it, by
 * its ID, sealed with the sealing key under a context of its own. The address itself stands in the
 * email's record, so the link shows it to nobody. The token is `<key version>.<base64url>`, like
 * the unsubscribe token.
 */
const CONTEXT = 'email-change:v1';

export function emailChangeToken(keyring: Keyring, messageId: string): string {
  if (!isUuidv7(messageId)) throw new Error('an email-change token names a message by its ID');
  const sealed = seal(keyring, messageId, CONTEXT);
  return `${sealed.keyVersion}.${sealed.ciphertext.toString('base64url')}`;
}

/** The ID of the email that a token came with, or null for anything that is not one of ours. */
export function readEmailChangeToken(
  keyring: Keyring,
  token: string | null | undefined,
): string | null {
  const match = /^(\d{1,4})\.([A-Za-z0-9_-]{40,400})$/.exec(token ?? '');
  if (!match) return null;
  try {
    const plain = open(
      keyring,
      { keyVersion: Number(match[1]), ciphertext: Buffer.from(match[2] ?? '', 'base64url') },
      CONTEXT,
    ).toString('utf8');
    return isUuidv7(plain) ? plain : null;
  } catch {
    return null;
  }
}

/** The link itself, on the page where they gave the address. */
export function emailChangeUrl(origin: string, token: string): string {
  return `${origin.replace(/\/+$/, '')}${NEW_ADDRESS_PATH}?t=${encodeURIComponent(token)}`;
}
