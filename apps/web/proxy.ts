import { acceptRequestId, REQUEST_ID_HEADER } from '@sp/domain';
import { NextResponse, type NextRequest } from 'next/server';

import { contentSecurityPolicy } from './lib/security-headers';

/**
 * Runs before every route (Next 16 Proxy, formerly middleware): gives the request an ID that its
 * logs and queued jobs carry (plan 3.8), and a fresh CSP nonce.
 */
export function proxy(request: NextRequest): NextResponse {
  const requestId = acceptRequestId(request.headers.get(REQUEST_ID_HEADER));
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const csp = contentSecurityPolicy(nonce, process.env.NODE_ENV === 'development');

  const headers = new Headers(request.headers);
  headers.set(REQUEST_ID_HEADER, requestId);
  headers.set('x-nonce', nonce);
  headers.set('Content-Security-Policy', csp);

  const response = NextResponse.next({ request: { headers } });
  response.headers.set(REQUEST_ID_HEADER, requestId);
  response.headers.set('Content-Security-Policy', csp);
  return response;
}

export const config = {
  // Not static assets, which need neither an ID nor a nonce.
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
