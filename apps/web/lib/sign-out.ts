import type { SessionStore } from '@sp/db';
import { JOIN_PATH } from '@sp/domain';

import { webSessionStore } from './db';
import { readFormBody } from './http';
import { sameSitePath } from './paths';
import { currentSession, endSession, withCookie } from './session';

/** The field that the button for every device sends. */
export const EVERYWHERE = 'everywhere';

/**
 * POST `returnTo`, and `everywhere` for every browser and device: ends the session, deletes its
 * cookie (Cookie Notice 10.3) and goes on to that page, or home. Someone whose session has ended
 * already is signed out all the same; but whose other sessions to end, only a session says, so
 * without one `everywhere` leads to `/join`, to sign in and ask again. A post, so that no link
 * signs anyone out, and it works without JavaScript; the proxy has already refused one from
 * another origin (CSRF).
 */
export function signOutRoute(getSessions: () => SessionStore = webSessionStore) {
  return async (request: Request): Promise<Response> => {
    const form = await readFormBody(request, 1024);
    if (!form.ok) return form.response;
    const sessions = getSessions();
    let next = sameSitePath(form.value.get('returnTo'));
    if (form.value.has(EVERYWHERE)) {
      const session = await currentSession(request.headers, sessions);
      if (session) await sessions.revokeAllForUser(session.userId);
      else next = JOIN_PATH;
    }
    const deleted = await endSession(request, sessions);
    return withCookie(new Response(null, { status: 303, headers: { Location: next } }), deleted);
  };
}
