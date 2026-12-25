import type { SupportTopic } from '@sp/domain';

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

/** Where somebody writes to support (plan 14.1), and where the form is posted. */
export const CONTACT_PATH = '/help/contact';
export const CONTACT_SEND_PATH = '/help/contact/send';

/**
 * The AI assistant (plan 14.1). It opens over the help pages; at its own address somebody signs in
 * first, and it then opens over the index.
 */
export const ASK_PATH = '/help/ask';
export const ASK_SEND_PATH = '/help/ask/send';
/** Opens it on the index of the help pages, `/help?ask=1`. */
export const ASK_PARAM = 'ask';

/**
 * The support form with its first question answered: `/help/contact/not-working`. The topic is in
 * the path, so it is still known after somebody had to sign in first.
 */
export const contactPath = (topic: SupportTopic | null): string =>
  topic ? `${CONTACT_PATH}/${topic.replaceAll('_', '-')}` : CONTACT_PATH;
