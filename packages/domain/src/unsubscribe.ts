import { canonicalEmail } from './email';
import { open, seal, type Keyring } from './keys';

/**
 * Unsubscribe links (plan 3.7, RFC 8058): the address sealed with the sealing key (AES-256-GCM,
 * bound to this purpose), so the link names nobody to whoever reads it and cannot be forged or
 * moved to another address. Links never expire: an old email's unsubscribe must still work.
 * The token is `<key version>.<base64url>`.
 */
const CONTEXT = 'unsubscribe:v1';

export function unsubscribeToken(keyring: Keyring, email: string): string {
  const sealed = seal(keyring, JSON.stringify({ e: canonicalEmail(email) }), CONTEXT);
  return `${sealed.keyVersion}.${sealed.ciphertext.toString('base64url')}`;
}

/** The address a token was made for, or null for anything that is not one of ours. */
export function readUnsubscribeToken(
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
    );
    const { e } = JSON.parse(plain.toString('utf8')) as { e?: unknown };
    return typeof e === 'string' ? canonicalEmail(e) : null;
  } catch {
    return null;
  }
}

/** Where the footer link and the one-click header point (design 7.3; RFC 8058). */
export const UNSUBSCRIBE_PAGE_PATH = '/unsubscribe';
export const ONE_CLICK_PATH = '/unsubscribe/one-click';
export const PREFERENCES_PATH = '/unsubscribe/preferences';

/**
 * The two links a commercial email carries for an address: the footer link opens a page with one
 * button (a GET never unsubscribes), and the one-click URL takes the mail provider's POST.
 */
export function unsubscribeLinks(
  origin: string,
  token: string,
): { page: string; oneClick: string } {
  const base = origin.replace(/\/+$/, '');
  const query = `?t=${encodeURIComponent(token)}`;
  return {
    page: `${base}${UNSUBSCRIBE_PAGE_PATH}${query}`,
    oneClick: `${base}${ONE_CLICK_PATH}${query}`,
  };
}

/** The address as the unsubscribe pages show it: `m•••@gmail.com`. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1) return '•••';
  return `${email[0] ?? ''}•••${email.slice(at)}`;
}
