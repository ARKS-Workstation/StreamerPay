import type { SessionMethod } from '@sp/config';
import type { IssuedSession, Session, SessionStore } from '@sp/db';
import {
  checkCsrf,
  clearSessionCookie,
  CSRF_REFUSAL_MESSAGE,
  readSessionCookie,
  serializeSessionCookie,
} from '@sp/domain';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { ApiError } from './errors';
import type { ApiServer } from './server';

declare module 'fastify' {
  interface FastifyContextConfig {
    /**
     * Machine routes (webhooks, the game API) set `csrf: false`: they are authenticated by a
     * signature or a bearer token, skip the CSRF check, and can never read the session cookie.
     */
    csrf?: false;
  }
  interface FastifyInstance {
    sessions: SessionStore | null;
  }
  interface FastifyRequest {
    /** The signed-in session, read once per request; null when signed out. */
    session(): Promise<Session | null>;
  }
}

const memo = new WeakMap<FastifyRequest, Promise<Session | null>>();

const firstHeader = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

function storeOf(request: FastifyRequest): SessionStore {
  const store = request.server.sessions;
  if (!store) throw new Error('sessions need a session store: pass one to buildServer');
  return store;
}

function cookieToken(request: FastifyRequest): string | null {
  if (request.routeOptions.config.csrf === false) {
    throw new Error('a route without the CSRF check cannot read the session cookie');
  }
  return readSessionCookie(firstHeader(request.headers.cookie));
}

/**
 * Installs the CSRF check on every state-changing request (plan 3.4 Auth) and `request.session()`.
 * `allowedOrigins` is PUBLIC_ORIGIN: people reach `api` and `web` on one origin.
 */
export function installSessions(
  app: ApiServer,
  store: SessionStore | undefined,
  allowedOrigins: readonly string[],
): void {
  app.decorate('sessions', store ?? null);
  app.decorateRequest('session', function session(this: FastifyRequest) {
    let pending = memo.get(this);
    if (!pending) {
      const token = cookieToken(this);
      pending = token ? storeOf(this).read(token) : Promise.resolve(null);
      memo.set(this, pending);
    }
    return pending;
  });

  app.addHook('onRequest', async (request) => {
    // Nothing changes state on a route that does not exist, and machine routes opt out.
    if (request.is404 || request.routeOptions.config.csrf === false) return;
    const verdict = checkCsrf(
      request.method,
      (name) => firstHeader(request.headers[name]),
      allowedOrigins,
    );
    if (!verdict.ok) {
      request.log.warn({ csrf: verdict.reason }, 'refused a cross-site request');
      throw new ApiError(403, 'csrf_refused', CSRF_REFUSAL_MESSAGE);
    }
  });
}

/**
 * A preHandler that answers 401 unless the request is signed in, by one of `methods` if given
 * (the console takes passkey sessions only). A dead cookie is left alone: a request still in
 * flight when the person signed in again carries the old cookie, and deleting it would delete
 * the new one. It names nothing live and is replaced at the next sign-in.
 */
export function requireSession(methods?: readonly SessionMethod[]) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const session = await request.session();
    if (session && (!methods || methods.includes(session.method))) return;
    reply.header('cache-control', 'no-store');
    throw new ApiError(401, 'unauthorized', 'Sign in to continue.');
  };
}

/** The session `requireSession` let through. */
export async function signedIn(request: FastifyRequest): Promise<Session> {
  const session = await request.session();
  if (!session) throw new ApiError(401, 'unauthorized', 'Sign in to continue.');
  return session;
}

/**
 * Signs the request in and sets the cookie. Whatever session the browser presented is revoked
 * (rotation on sign-in), so call this only after the person has proved who they are.
 */
export async function startSession(
  request: FastifyRequest,
  reply: FastifyReply,
  input: { userId: string; method: SessionMethod },
): Promise<IssuedSession> {
  const issued = await storeOf(request).signIn({
    ...input,
    presentedToken: cookieToken(request),
  });
  memo.set(request, Promise.resolve(issued.session));
  reply.header('set-cookie', serializeSessionCookie(issued.token, issued.maxAgeSeconds));
  reply.header('cache-control', 'no-store');
  return issued;
}

/** Signs the request out: revokes its session and deletes the cookie. */
export async function endSession(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const token = cookieToken(request);
  if (token) await storeOf(request).revoke(token);
  memo.set(request, Promise.resolve(null));
  reply.header('set-cookie', clearSessionCookie());
  reply.header('cache-control', 'no-store');
}
