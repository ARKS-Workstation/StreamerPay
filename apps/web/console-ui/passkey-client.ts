import { startAuthentication, startRegistration } from '@simplewebauthn/browser';

/**
 * The browser half of console sign-in (plan 3.4 Auth, 3.9): ask the server for options, let the
 * browser's authenticator answer, send the answer back. Every failure becomes one plain sentence.
 */
export type PasskeyResult =
  { ok: true; needsAnotherPasskey: boolean } | { ok: false; message: string };

async function post(path: string, body: unknown): Promise<{ ok: boolean; json: unknown }> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'same-origin',
  });
  return { ok: response.ok, json: await response.json().catch(() => null) };
}

const serverMessage = (json: unknown, fallback: string): string => {
  const message = (json as { error?: { message?: unknown } } | null)?.error?.message;
  return typeof message === 'string' ? message : fallback;
};

/** What a browser or authenticator refusal means to the person at the keyboard. */
function authenticatorMessage(error: unknown, action: 'sign-in' | 'register'): string {
  const name = error instanceof Error ? error.name : '';
  if (name === 'InvalidStateError') {
    return 'This device already holds a passkey for your account. Use another device or security key.';
  }
  if (name === 'NotSupportedError' || name === 'SecurityError') {
    return 'This browser can’t use passkeys here. Try another browser or device.';
  }
  return action === 'sign-in'
    ? 'Sign-in didn’t finish. Try again.'
    : 'The passkey wasn’t created. Try again.';
}

const needsAnother = (json: unknown) =>
  Boolean((json as { needsAnotherPasskey?: unknown } | null)?.needsAnotherPasskey);

/** Signs in with any passkey this device or a security key holds for the console. */
export async function signInWithPasskey(): Promise<PasskeyResult> {
  const options = await post('/console/api/sign-in/options', {});
  if (!options.ok) return { ok: false, message: serverMessage(options.json, 'Try again.') };
  let response: unknown;
  try {
    response = await startAuthentication({ optionsJSON: options.json as never });
  } catch (error) {
    return { ok: false, message: authenticatorMessage(error, 'sign-in') };
  }
  const result = await post('/console/api/sign-in', { response });
  if (!result.ok) return { ok: false, message: serverMessage(result.json, 'Try again.') };
  return { ok: true, needsAnotherPasskey: needsAnother(result.json) };
}

/**
 * Registers a passkey: through a one-time `link` (an invite or recovery, which also signs in), or
 * as the signed-in founder's next passkey.
 */
export async function registerPasskey(input: {
  link?: string;
  name?: string;
}): Promise<PasskeyResult> {
  const linkPart = input.link ? { link: input.link } : {};
  const options = await post('/console/api/passkeys/options', linkPart);
  if (!options.ok) return { ok: false, message: serverMessage(options.json, 'Try again.') };
  let response: unknown;
  try {
    response = await startRegistration({ optionsJSON: options.json as never });
  } catch (error) {
    return { ok: false, message: authenticatorMessage(error, 'register') };
  }
  const name = input.name?.trim();
  const result = await post('/console/api/passkeys', {
    ...linkPart,
    ...(name ? { name } : {}),
    response,
  });
  if (!result.ok) return { ok: false, message: serverMessage(result.json, 'Try again.') };
  return { ok: true, needsAnotherPasskey: needsAnother(result.json) };
}
