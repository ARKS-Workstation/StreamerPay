import { isUuidv7 } from './ids';
import { open, seal, type Keyring } from './keys';

/**
 * The signed lead token on E1-E3's button (plan 11.2): `/join?t=<token>`. It names the lead and
 * the email that carried it, so the `/join` page can tie a sign-up to its lead and credit the
 * variant that won it (T34). Sealed with the sealing key, so the link shows neither ID and cannot
 * be made up; it never expires, because an old email's button must still lead somewhere. The
 * token is `<key version>.<base64url>`, like the unsubscribe token, under its own context so one
 * can never be read as the other.
 */
const CONTEXT = 'lead:v1';

/** Where the button leads (design 7.3 `/join`). */
export const JOIN_PATH = '/join';

export interface LeadTokenClaims {
  leadId: string;
  /** The sequence email whose button it is. */
  messageId: string;
}

export function leadToken(keyring: Keyring, claims: LeadTokenClaims): string {
  if (!isUuidv7(claims.leadId) || !isUuidv7(claims.messageId)) {
    throw new Error('a lead token names a lead and a message by their IDs');
  }
  const sealed = seal(keyring, JSON.stringify({ l: claims.leadId, m: claims.messageId }), CONTEXT);
  return `${sealed.keyVersion}.${sealed.ciphertext.toString('base64url')}`;
}

/** The lead and email a token was made for, or null for anything that is not one of ours. */
export function readLeadToken(
  keyring: Keyring,
  token: string | null | undefined,
): LeadTokenClaims | null {
  const match = /^(\d{1,4})\.([A-Za-z0-9_-]{40,400})$/.exec(token ?? '');
  if (!match) return null;
  try {
    const plain = open(
      keyring,
      { keyVersion: Number(match[1]), ciphertext: Buffer.from(match[2] ?? '', 'base64url') },
      CONTEXT,
    );
    const { l, m } = JSON.parse(plain.toString('utf8')) as { l?: unknown; m?: unknown };
    if (typeof l !== 'string' || typeof m !== 'string' || !isUuidv7(l) || !isUuidv7(m)) return null;
    return { leadId: l, messageId: m };
  } catch {
    return null;
  }
}

/** The button's URL on `origin`. */
export function joinUrl(origin: string, token: string): string {
  return `${origin.replace(/\/+$/, '')}${JOIN_PATH}?t=${encodeURIComponent(token)}`;
}
