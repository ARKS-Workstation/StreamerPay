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

/** Providers whose users get everything after a "+" in their own mailbox, whatever it says. */
const TAGS_STAY_IN_THE_MAILBOX: ReadonlySet<string> = new Set([
  'gmail.com',
  ...['outlook.com', 'hotmail.com', 'live.com', 'msn.com'],
  ...['icloud.com', 'me.com', 'mac.com'],
  ...['proton.me', 'protonmail.com', 'pm.me', 'fastmail.com'],
]);

/**
 * Whether two addresses are surely one mailbox: they are written the same, or they differ only in what
 * their provider ignores. `normalizeEmail` is about something else: it counts `maya+x@` as `maya@`
 * everywhere, so that nobody gets an advantage twice, while at some providers that is another person's
 * mailbox. Whoever reads it must not get into Maya's account.
 */
export function sameMailbox(one: string, other: string): boolean {
  if (canonicalEmail(one) === canonicalEmail(other)) return true;
  const simplified = normalizeEmail(one);
  return (
    simplified === normalizeEmail(other) && TAGS_STAY_IN_THE_MAILBOX.has(split(simplified).domain)
  );
}
