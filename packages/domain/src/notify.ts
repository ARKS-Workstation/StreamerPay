import { createHash, hkdfSync } from 'node:crypto';

import type { Keyring } from './keys';

/**
 * The link that confirms a notify-me sign-up (plan 9.5). Its secret comes from the sign-up's ID and
 * the sealing key, so the worker can put it in the email again on every try, while the database
 * holds only its hash: whoever reads the database can confirm nobody.
 */
const PURPOSE = 'notify-confirm:v1';

/** The page the link opens, with one button; opening it changes nothing. */
export const NOTIFY_CONFIRM_PATH = '/notify/confirm';

const tokenWith = (key: Buffer, signupId: string): string =>
  Buffer.from(hkdfSync('sha256', key, signupId, PURPOSE, 32)).toString('base64url');

const hashOf = (token: string): string => createHash('sha256').update(token).digest('hex');

/** What a new sign-up stores of its link: the hash of its token. */
export function newNotifyTokenHash(keyring: Keyring, signupId: string): string {
  return hashOf(tokenWith(keyring.key(keyring.current), signupId));
}

/**
 * The token of a sign-up's link, made again for its email under whichever key it was stored with.
 * Null when that key is gone.
 */
export function notifyToken(keyring: Keyring, signupId: string, hash: string): string | null {
  return (
    keyring.versions
      .map((version) => tokenWith(keyring.key(version), signupId))
      .find((token) => hashOf(token) === hash) ?? null
  );
}

/** What to look a link's token up by; null for anything that cannot be one of ours. */
export function notifyTokenHash(token: string | null | undefined): string | null {
  return token && /^[A-Za-z0-9_-]{43}$/.test(token) ? hashOf(token) : null;
}

export function notifyConfirmUrl(origin: string, token: string): string {
  return `${origin.replace(/\/+$/, '')}${NOTIFY_CONFIRM_PATH}?t=${token}`;
}
