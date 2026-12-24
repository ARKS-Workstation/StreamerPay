/** A refusal as a console route words it; some routes say more than this. */
export interface RouteError {
  code?: string;
  message?: string;
}

/** What a console route answered: its JSON, or why it refused. */
export type ConsoleAnswer<T, E extends RouteError = RouteError> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: string;
      message: string;
      /** The refusal as the route sent it, if it did. */
      error: E | null;
    };

/** For a change: it may have been made, with only the answer lost on the way. */
const LOST_CHANGE = 'We couldn’t reach StreamerPay. Reload to see whether it changed.';
/** For a request that changes nothing, so another costs nothing. */
export const LOST_QUESTION = 'We couldn’t reach StreamerPay. Try again.';

/**
 * POSTs JSON to a console route, which always answers with JSON. It never throws: a connection
 * that drops is a refusal too, with words to show (`lost`), so no dialog is left waiting for an
 * answer that will not come.
 */
export async function consoleRequest<T = unknown, E extends RouteError = RouteError>(
  path: string,
  body: unknown = {},
  lost: string = LOST_CHANGE,
): Promise<ConsoleAnswer<T, E>> {
  const unreachable = { ok: false, code: 'unreachable', message: lost, error: null } as const;
  let response: Response;
  try {
    response = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'same-origin',
    });
  } catch {
    return unreachable;
  }
  const json = (await response.json().catch(() => null)) as (T & { error?: E }) | null;
  if (response.ok) return json ? { ok: true, value: json } : unreachable;
  const error = json?.error ?? null;
  return {
    ok: false,
    code: error?.code ?? 'unknown',
    message: error?.message ?? 'That didn’t work. Try again.',
    error,
  };
}

/** Makes a change; returns the message to show when it was not made, or nothing. */
export async function consolePost(path: string, body?: unknown): Promise<string | undefined> {
  const answer = await consoleRequest(path, body);
  return answer.ok ? undefined : answer.message;
}
