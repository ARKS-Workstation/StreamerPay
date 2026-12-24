/**
 * Security headers (plan 3.6, 9.7). The static ones go on every response from next.config; the
 * Content-Security-Policy carries a fresh nonce per request and is set by the proxy.
 */
export const STATIC_SECURITY_HEADERS: readonly { key: string; value: string }[] = [
  { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  {
    key: 'Permissions-Policy',
    value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  },
];

/**
 * No page may be framed, except the console's email previews (`/console/preview/`), which only
 * our own console frames and which set their own stricter policy (lib/variants.ts).
 */
export const FRAME_HEADERS: readonly { key: string; value: string }[] = [
  { key: 'X-Frame-Options', value: 'DENY' },
];
export const FRAMEABLE_PREFIX = '/console/preview/';

/**
 * The email fonts (`public/email-fonts`, design 10.1): a mail client loads them from inside a
 * message, on no origin of ours, so they allow any origin, and they change only with a new name.
 */
export const EMAIL_FONT_HEADERS: readonly { key: string; value: string }[] = [
  { key: 'Access-Control-Allow-Origin', value: '*' },
  { key: 'Cache-Control', value: 'public, max-age=604800' },
];

/** What one page needs from beyond our own origin; every other page keeps the policy as it is. */
export interface PolicyOpening {
  /** Where a game page's trailer and its captions come from: the `assets` bucket. */
  media?: string | null;
  /** Where the bot check's script and its frame come from, on a page with a form it protects. */
  botCheck?: string | null;
  /** Where Twitch's player comes from, on the page of a streamer who is live. */
  player?: string | null;
}

/**
 * A strict, nonce-based CSP: only our own scripts and styles, and inline ones carrying this
 * request's nonce. Development adds 'unsafe-eval', which React needs there and only there. Forms
 * post only to us, and every redirect of a form's submission stays with us too: `/join`'s press
 * ends on our own `/join/go` page, which moves on to the platform's sign-in. Pictures from the
 * `assets` bucket come through our own image address, so only a trailer needs an opening.
 *
 * The bot check's script is one that our own script adds, which 'strict-dynamic' lets run by itself;
 * naming its origin is for browsers too old to know that word.
 */
export function contentSecurityPolicy(
  nonce: string,
  development: boolean,
  opening: PolicyOpening = {},
): string {
  const { media, botCheck, player } = opening;
  const frames = [botCheck, player].filter(Boolean);
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${development ? " 'unsafe-eval'" : ''}${botCheck ? ` ${botCheck}` : ''}`,
    // In development Next.js injects styles from script, which a nonce cannot cover; a browser
    // ignores 'unsafe-inline' wherever a nonce is listed, so development lists none.
    development ? "style-src 'self' 'unsafe-inline'" : `style-src 'self' 'nonce-${nonce}'`,
    "img-src 'self' blob: data:",
    ...(media ? [`media-src 'self' ${media}`] : []),
    ...(frames.length > 0 ? [`frame-src 'self' ${frames.join(' ')}`] : []),
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    'upgrade-insecure-requests',
  ].join('; ');
}
