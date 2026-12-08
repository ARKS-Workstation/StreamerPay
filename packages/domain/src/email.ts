/**
 * Email handling (plan section 4 conventions): an address is stored lowercased, plus a
 * normalized form used only for uniqueness, so one person cannot claim two notify-me credits,
 * two leads or two buyer accounts by adding a plus-tag or Gmail dots.
 */

/** Gmail ignores dots in the local part, and googlemail.com is the same mailbox as gmail.com. */
const GMAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com']);

function split(address: string): { local: string; domain: string } {
  const at = address.lastIndexOf('@');
  const local = address.slice(0, at);
  const domain = address.slice(at + 1);
  if (at <= 0 || domain === '') {
    throw new Error('Not an email address');
  }
  return { local, domain };
}

/** The address as stored: trimmed and lowercased. */
export function canonicalEmail(address: string): string {
  const lowered = address.trim().toLowerCase();
  split(lowered);
  return lowered;
}

/**
 * The form used for uniqueness: lowercased, with any plus-tag removed, and for Gmail the dots
 * removed and googlemail.com folded into gmail.com. Idempotent.
 */
export function normalizeEmail(address: string): string {
  const { local, domain } = split(canonicalEmail(address));
  let normalizedLocal = local;
  // A plus-tag follows the mailbox name; a local part that starts with "+" has no name to keep.
  const plus = normalizedLocal.indexOf('+');
  if (plus > 0) normalizedLocal = normalizedLocal.slice(0, plus);

  let normalizedDomain = domain;
  if (GMAIL_DOMAINS.has(domain)) {
    normalizedLocal = normalizedLocal.replaceAll('.', '');
    normalizedDomain = 'gmail.com';
  }
  if (normalizedLocal === '') throw new Error('Not an email address');
  return `${normalizedLocal}@${normalizedDomain}`;
}
