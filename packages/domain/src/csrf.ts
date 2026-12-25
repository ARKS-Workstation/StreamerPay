/**
 * The CSRF check every state-changing request passes (plan 3.4 Auth), in `web` and `api` alike.
 *
 * It reads what the browser itself says about where a request came from, which a page on another
 * site cannot forge. `Sec-Fetch-Site` (every current browser) must be `same-origin`, or `none` for
 * a request the person started themselves (a bookmark, the address bar). Where it is missing, the
 * `Origin` header must be one of ours. A request that is neither from our origin nor from a
 * browser that says so is refused: a state-changing request without either header does not come
 * from any browser we support. Safe methods pass, because they never change state.
 *
 * This is the same rule as Go's `http.CrossOriginProtection`, stricter in one place (a request
 * without either header is refused). Cookies are also SameSite=Lax, so a browser that ignored
 * both headers still would not send the session on a cross-site POST.
 */
export const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

export type CsrfRefusal = 'cross_site' | 'foreign_origin' | 'no_origin';

export type CsrfVerdict = { ok: true } | { ok: false; reason: CsrfRefusal };

/** Reads one request header by its lowercase name. */
export type HeaderReader = (name: string) => string | null | undefined;

/** Lowercases scheme and host and checks it is a bare origin; throws on anything else. */
export function normalizeOrigin(origin: string): string {
  const url = new URL(origin);
  if (url.origin === 'null' || `${url.origin}/` !== url.href) {
    throw new Error(`not an origin: ${origin}`);
  }
  return url.origin;
}

/**
 * Decides whether a request may change state. `allowedOrigins` are the origins people reach the
 * site on (PUBLIC_ORIGIN), compared exactly after normalizing.
 */
export function checkCsrf(
  method: string,
  header: HeaderReader,
  allowedOrigins: readonly string[],
): CsrfVerdict {
  if (SAFE_METHODS.has(method.toUpperCase())) return { ok: true };
  const allowed = new Set(allowedOrigins.map(normalizeOrigin));
  const origin = header('origin')?.trim();
  const fromAllowedOrigin = (): boolean => {
    if (!origin) return false;
    try {
      return allowed.has(normalizeOrigin(origin));
    } catch {
      return false;
    }
  };

  const site = header('sec-fetch-site')?.trim().toLowerCase();
  if (site) {
    if (site === 'same-origin' || site === 'none') return { ok: true };
    // A sibling site we serve ourselves may still be listed as allowed.
    return fromAllowedOrigin() ? { ok: true } : { ok: false, reason: 'cross_site' };
  }
  if (!origin) return { ok: false, reason: 'no_origin' };
  return fromAllowedOrigin() ? { ok: true } : { ok: false, reason: 'foreign_origin' };
}

/**
 * Whether the browser says it opened this address from a page of ours, by a link, a form or a
 * script there: not from another site, an app, a bookmark or the address bar. For an address that
 * only takes somebody on from a page they must have seen first.
 *
 * `Sec-Fetch-Site` decides, and speaks for every redirect on the way. Safari sends it only since
 * 2023 (16.4): where it is missing, the `Referer` must be a page of ours, which no other site can
 * make a browser say. With neither, the answer is no.
 */
export function fromOwnPage(header: HeaderReader, ownOrigins: readonly string[]): boolean {
  const site = header('sec-fetch-site')?.trim().toLowerCase();
  if (site) return site === 'same-origin';
  const referrer = header('referer')?.trim();
  if (!referrer || !URL.canParse(referrer)) return false;
  return ownOrigins.map(normalizeOrigin).includes(new URL(referrer).origin);
}

/** The message both apps answer a refused request with (403). */
export const CSRF_REFUSAL_MESSAGE =
  'This request did not come from StreamerPay, so it was refused.';
