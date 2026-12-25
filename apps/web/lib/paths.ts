/** Where every "Sign out" posts (`lib/sign-out.ts`). */
export const SIGN_OUT_PATH = '/sign-out';
/** What somebody sees who has just closed their account. */
export const GOODBYE_PATH = '/goodbye';
/** Where a founder signs in, and where the console sends anyone who has not. */
export const CONSOLE_SIGN_IN = '/console/sign-in';
/** Somebody's page in the console, by the ID of a creator, lead, sign-up or account of theirs. */
export const personPath = (id: string) => `/console/messages/people/${id}`;

/**
 * A path on this site to send someone back to. Anything else (another host, `//host`, a scheme, a
 * backslash or whitespace that a browser might read as another host) goes home instead, so a form
 * cannot be used as an open redirect.
 */
export function sameSitePath(value: string | null | undefined): string {
  if (!value || !value.startsWith('/') || value.startsWith('//') || /[\\\s]/.test(value)) {
    return '/';
  }
  return value;
}
