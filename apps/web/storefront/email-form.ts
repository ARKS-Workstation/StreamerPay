/**
 * What the public forms that ask for an email address share (notify-me, signing in): how they are
 * sent, and what they say when that fails (design 9.3).
 */

const PROBLEM = {
  bad_email: 'That doesn’t look like an email address. Check it and try again.',
  bot_check: 'Our bot check didn’t pass. Try again.',
  no_bot_check:
    'We couldn’t run our bot check. If you block scripts, allow challenges.cloudflare.com, then try again.',
  offline: 'That didn’t go through. Check your connection, then try again.',
  unavailable: 'Something broke on our side. Try again in a minute.',
} as const;

export type FormFailure = keyof typeof PROBLEM;

/** What happened, and what to do about it. */
export const formProblem = (failure: FormFailure): string => PROBLEM[failure];

/** After a form that the browser sent by itself, before the page's script could. */
export const SEND_AGAIN = 'That didn’t go through. Enter your email again.';

/** Posts a form to a route of ours. Its own answer, or why there is none. */
export async function postForm<Answer extends { status: string }>(
  action: string,
  body: URLSearchParams,
): Promise<Answer | { status: 'offline' | 'unavailable' }> {
  let response: Response;
  try {
    response = await fetch(action, {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body,
      credentials: 'same-origin',
    });
  } catch {
    return { status: 'offline' };
  }
  if (!response.ok && response.status !== 429) return { status: 'unavailable' };
  return response.json().catch(() => ({ status: 'unavailable' })) as Promise<Answer>;
}
