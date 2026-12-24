import {
  acceptRequestId,
  checkCsrf,
  CSRF_REFUSAL_MESSAGE,
  gameSlugOf,
  ONE_CLICK_PATH,
  REQUEST_ID_HEADER,
  SAFE_METHODS,
} from '@sp/domain';
import { NextResponse, type NextRequest } from 'next/server';

import { assetsOrigin } from './lib/assets';
import { webPublicOrigin } from './lib/env';
import {
  contentSecurityPolicy,
  FRAMEABLE_PREFIX,
  type PolicyOpening,
} from './lib/security-headers';

/**
 * Paths a POST may reach from anywhere. The one-click unsubscribe (RFC 8058) is posted by mail
 * providers' servers, which send no origin; the sealed token in its URL is the permission, and
 * the only thing it can do is unsubscribe the address it names.
 */
const CSRF_EXEMPT_PATHS: ReadonlySet<string> = new Set([ONE_CLICK_PATH]);

/** What the page at `pathname` may load from beyond our own origin. */
function policyOpening(pathname: string): PolicyOpening {
  return gameSlugOf(pathname) ? { media: assetsOrigin() } : {};
}

/**
 * Runs before every route (Next 16 Proxy, formerly middleware): gives the request an ID that its
 * logs and queued jobs carry (plan 3.8) and a fresh CSP nonce, and refuses any state-changing
 * request that did not come from our own origin (CSRF, plan 3.4 Auth), Server Actions included.
 */
export function proxy(request: NextRequest): NextResponse {
  const requestId = acceptRequestId(request.headers.get(REQUEST_ID_HEADER));
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const csp = contentSecurityPolicy(
    nonce,
    process.env.NODE_ENV === 'development',
    policyOpening(request.nextUrl.pathname),
  );

  if (!SAFE_METHODS.has(request.method) && !CSRF_EXEMPT_PATHS.has(request.nextUrl.pathname)) {
    const verdict = checkCsrf(request.method, (name) => request.headers.get(name), [
      webPublicOrigin(),
    ]);
    if (!verdict.ok) {
      const refused = NextResponse.json(
        { error: { code: 'csrf_refused', message: CSRF_REFUSAL_MESSAGE, requestId } },
        { status: 403 },
      );
      refused.headers.set(REQUEST_ID_HEADER, requestId);
      refused.headers.set('Content-Security-Policy', csp);
      refused.headers.set('Cache-Control', 'no-store');
      return refused;
    }
  }

  const headers = new Headers(request.headers);
  headers.set(REQUEST_ID_HEADER, requestId);
  headers.set('x-nonce', nonce);
  headers.set('Content-Security-Policy', csp);

  const response = NextResponse.next({ request: { headers } });
  response.headers.set(REQUEST_ID_HEADER, requestId);
  // An email preview sets its own, stricter policy, which our console may frame (lib/variants.ts).
  if (!request.nextUrl.pathname.startsWith(FRAMEABLE_PREFIX)) {
    response.headers.set('Content-Security-Policy', csp);
  }
  return response;
}

export const config = {
  // Not static assets, which need neither an ID nor a nonce, and are only ever read.
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
