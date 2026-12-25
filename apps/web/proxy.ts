import { CODE_COOKIE_SECONDS } from '@sp/config';
import {
  acceptRequestId,
  checkCsrf,
  creatorHandleOf,
  CSRF_REFUSAL_MESSAGE,
  gameSlugOf,
  ONE_CLICK_PATH,
  REQUEST_ID_HEADER,
  SAFE_METHODS,
  serializeCodeCookie,
  withCodeCookie,
} from '@sp/domain';
import { NextResponse, type NextFetchEvent, type NextRequest } from 'next/server';

import { assetsOrigin } from './lib/assets';
import { emailSignInBotCheck, gamePageBotCheck } from './lib/bot-check';
import { followCodeLink } from './lib/creator-code';
import { webPublicOrigin } from './lib/env';
import { creatorPagePlayer } from './lib/live-player';
import { requestLogger } from './lib/log';
import { hasOwnPolicy } from './lib/own-policy';
import {
  contentSecurityPolicy,
  FRAMEABLE_PREFIX,
  type PolicyOpening,
} from './lib/security-headers';
import { noteSighting } from './lib/sightings';
import { logVisit } from './lib/visits';

/**
 * Paths a POST may reach from anywhere. The one-click unsubscribe (RFC 8058) is posted by mail
 * providers' servers, which send no origin; the sealed token in its URL is the permission, and
 * the only thing it can do is unsubscribe the address it names.
 */
const CSRF_EXEMPT_PATHS: ReadonlySet<string> = new Set([ONE_CLICK_PATH]);

/** What the page a request opens may load from beyond our own origin, and no more than it uses. */
async function policyOpening({
  headers,
  nextUrl: { pathname },
}: Pick<NextRequest, 'headers' | 'nextUrl'>): Promise<PolicyOpening> {
  // What links go by as well: the router never opens such a page inside another.
  if (!hasOwnPolicy(pathname)) return {};
  const slug = gameSlugOf(pathname);
  if (slug) return { media: assetsOrigin(), botCheck: await gamePageBotCheck(slug) };
  const handle = creatorHandleOf(pathname);
  if (handle) return { player: await creatorPagePlayer(handle) };
  return { botCheck: await emailSignInBotCheck(pathname, headers) };
}

/**
 * Runs before every route (Next 16 Proxy, formerly middleware): gives the request an ID that its
 * logs and queued jobs carry (plan 3.8) and a fresh CSP nonce, and refuses any state-changing
 * request that did not come from our own origin (CSRF, plan 3.4 Auth), Server Actions included.
 * A streamer's link applies its code here (plan 6.1 step 1), because a page cannot set a cookie
 * while it renders: the answer sets it, and the page reads it as if the browser had sent it. The
 * visit is logged beside the page (9.3), which never waits for it. A creator's own dashboard is
 * noted here too (13), for the same reason: it may give the browser its device ID.
 */
export async function proxy(
  request: NextRequest,
  event?: Pick<NextFetchEvent, 'waitUntil'>,
): Promise<NextResponse> {
  const requestId = acceptRequestId(request.headers.get(REQUEST_ID_HEADER));
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const policy = (opening?: PolicyOpening) =>
    contentSecurityPolicy(nonce, process.env.NODE_ENV === 'development', opening);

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
      refused.headers.set('Content-Security-Policy', policy());
      refused.headers.set('Cache-Control', 'no-store');
      return refused;
    }
  }

  const headers = new Headers(request.headers);
  headers.set(REQUEST_ID_HEADER, requestId);
  headers.set('x-nonce', nonce);

  const { method, nextUrl } = request;
  const [link, opening, sighting] = await Promise.all([
    followCodeLink(request).catch((error: unknown) => {
      // The page still opens, at the full price, and offers the link's code by hand.
      requestLogger(headers).error({ event: 'code.follow_failed', err: error }, 'code not applied');
      return null;
    }),
    policyOpening(request).catch((error: unknown) => {
      requestLogger(headers).error({ event: 'policy.opening_failed', err: error }, 'policy kept');
      return {};
    }),
    noteSighting({ headers, method, nextUrl }),
  ]);
  const csp = policy(opening);
  headers.set('Content-Security-Policy', csp);
  const visit = link && logVisit({ headers }, link);
  for (const noted of [visit, sighting]) if (noted) event?.waitUntil(noted.done);
  const applied = link?.applied;
  if (applied) headers.set('cookie', withCodeCookie(headers.get('cookie'), applied));

  const response = NextResponse.next({ request: { headers } });
  response.headers.set(REQUEST_ID_HEADER, requestId);
  if (applied) {
    response.headers.append('Set-Cookie', serializeCodeCookie(applied, CODE_COOKIE_SECONDS));
  }
  for (const noted of [visit, sighting]) {
    if (noted?.setCookie) response.headers.append('Set-Cookie', noted.setCookie);
  }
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
