import { isUuidv7 } from './ids';
import { open, seal, type Keyring } from './keys';

/** A link in one of our emails, which only whoever got that email has. */
export interface MessageLink {
  /** The token for the email with this ID. */
  token(keyring: Keyring, messageId: string): string;
  /** The link itself. */
  url(origin: string, token: string): string;
  /** The ID of the email that a token (`?t=`) came with, or null for anything that is not ours. */
  read(keyring: Keyring, token: string | null | undefined): string | null;
}

/**
 * A kind of link that leads to `path`. Its token is the email's ID, sealed with the sealing key under
 * a context of its own, so a link of one kind is nothing on the page of another, and nobody can make
 * one up. What the link is about stands in our records, never in the link. The token is
 * `<key version>.<base64url>`, like the unsubscribe token.
 */
export const messageLink = (context: string, path: string): MessageLink => ({
  token: (keyring, messageId) => {
    if (!isUuidv7(messageId)) throw new Error('the token of a link names a message by its ID');
    const sealed = seal(keyring, messageId, context);
    return `${sealed.keyVersion}.${sealed.ciphertext.toString('base64url')}`;
  },
  url: (origin, token) => `${origin.replace(/\/+$/, '')}${path}?t=${encodeURIComponent(token)}`,
  read: (keyring, token) => {
    const match = /^(\d{1,4})\.([A-Za-z0-9_-]{40,400})$/.exec(token ?? '');
    if (!match) return null;
    try {
      const plain = open(
        keyring,
        { keyVersion: Number(match[1]), ciphertext: Buffer.from(match[2] ?? '', 'base64url') },
        context,
      ).toString('utf8');
      return isUuidv7(plain) ? plain : null;
    } catch {
      return null;
    }
  },
});
