import type { Closed } from '../lib/own-data';

/** The page to go to, or why the account is as it was. */
export type ClosingAnswer =
  { ok: true; next: string } | { ok: false; title?: string; message: string };

/** Asks for an account to be closed, from the dialog that says what that does. */
export async function askToClose(path: string, body: object): Promise<ClosingAnswer> {
  try {
    const response = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'same-origin',
    });
    if (response.ok) return { ok: true, ...((await response.json()) as Closed) };
    const refused = (await response.json().catch(() => null)) as {
      error?: { message?: string };
    } | null;
    return { ok: false, message: refused?.error?.message ?? 'That didn’t work. Try again.' };
  } catch {
    // It may have gone through, with only the answer lost on the way.
    return {
      ok: false,
      title: 'We couldn’t reach StreamerPay.',
      message: 'Reload the page to see whether it went through.',
    };
  }
}

/** Goes on to the page that says goodbye, in place of this one, which there is no way back to. */
export async function sayGoodbye(next: string): Promise<never> {
  window.location.replace(next);
  // Whoever waits for this, such as a button, waits until the page is gone.
  return new Promise(() => undefined);
}
