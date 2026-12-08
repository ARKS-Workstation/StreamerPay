import type { SessionMethod } from '@sp/config';
import type { IssuedSession, Session, SessionStore } from '@sp/db';
import {
  clearSessionCookie,
  readSessionCookie,
  REQUEST_ID_HEADER,
  serializeSessionCookie,
} from '@sp/domain';

import { webSessionStore } from './db';

/** Anything with request headers: a route handler's Request, or `await headers()` on a page. */
export interface HeaderSource {
  get(name: string): string | null;
}

/** The signed-in session for a request, or null (plan 3.4 Auth). */
export async function currentSession(
  headers: HeaderSource,
  store: SessionStore = webSessionStore(),
): Promise<Session | null> {
  return store.read(readSessionCookie(headers.get('cookie')));
}

/**
 * Signs the request in once the person has proved who they are (an email code, OAuth, a passkey).
 * Whatever session the browser presented is revoked (rotation on sign-in). Put the returned
 * Set-Cookie value on the response with `withCookie`.
 */
export async function startSession(
  request: Request,
  input: { userId: string; method: SessionMethod },
  store: SessionStore = webSessionStore(),
): Promise<{ issued: IssuedSession; setCookie: string }> {
  const issued = await store.signIn({
    ...input,
    presentedToken: readSessionCookie(request.headers.get('cookie')),
  });
  return { issued, setCookie: serializeSessionCookie(issued.token, issued.maxAgeSeconds) };
}

/** Signs the request out; returns the Set-Cookie value that deletes the cookie. */
export async function endSession(
  request: Request,
  store: SessionStore = webSessionStore(),
): Promise<string> {
  await store.revoke(readSessionCookie(request.headers.get('cookie')));
  return clearSessionCookie();
}

/**
 * The response with a Set-Cookie header added; responses that set cookies are never cached. It
 * builds a new Response, because some (`Response.redirect()`) have headers that cannot change.
 */
export function withCookie(response: Response, setCookie: string): Response {
  const headers = new Headers(response.headers);
  headers.append('Set-Cookie', setCookie);
  headers.set('Cache-Control', 'no-store');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export interface SessionGuardOptions {
  /** Only sessions signed in these ways pass (the console: passkey). */
  methods?: readonly SessionMethod[];
  /** Defaults to the shared Postgres-backed store. */
  store?: SessionStore;
}

/**
 * Wraps a Next.js route handler: it runs only for a signed-in request, and gets the session.
 * Otherwise the answer is 401 in the api's error format. A dead cookie is left alone: a request
 * still in flight when the person signed in again carries the old cookie, and deleting it would
 * delete the new one.
 */
export function withSession<Context>(
  handler: (request: Request, context: Context, session: Session) => Response | Promise<Response>,
  options: SessionGuardOptions = {},
) {
  return async (request: Request, context: Context): Promise<Response> => {
    const session = await currentSession(request.headers, options.store ?? webSessionStore());
    if (session && (!options.methods || options.methods.includes(session.method))) {
      return handler(request, context, session);
    }
    return Response.json(
      {
        error: {
          code: 'unauthorized',
          message: 'Sign in to continue.',
          requestId: request.headers.get(REQUEST_ID_HEADER) ?? '',
        },
      },
      { status: 401, headers: { 'Cache-Control': 'no-store' } },
    );
  };
}
