import { startAuthentication, startRegistration } from '@simplewebauthn/browser';

import {
  consoleRequest,
  LOST_QUESTION,
  type ConsoleAnswer,
  type RouteError,
} from './console-request';

/**
 * The browser half of console sign-in (plan 3.4 Auth, 3.9): ask the server for options, let the
 * browser's authenticator answer, send the answer back. Every failure becomes one plain sentence.
 */
export type PasskeyResult =
  { ok: true; needsAnotherPasskey: boolean } | { ok: false; message: string };

/** What a browser or authenticator refusal means to the person at the keyboard. */
function authenticatorMessage(error: unknown, action: 'sign-in' | 'register' | 'confirm'): string {
  const name = error instanceof Error ? error.name : '';
  if (name === 'InvalidStateError') {
    return 'This device already holds a passkey for your account. Use another device or security key.';
  }
  if (name === 'NotSupportedError' || name === 'SecurityError') {
    return 'This browser can’t use passkeys here. Try another browser or device.';
  }
  return {
    'sign-in': 'Sign-in didn’t finish. Try again.',
    register: 'The passkey wasn’t created. Try again.',
    confirm: 'Nothing changed: the passkey wasn’t used. Try again.',
  }[action];
}

/** The answer to a passkey the server took. */
type Taken = { needsAnotherPasskey: boolean };

/** Signs in with any passkey this device or a security key holds for the console. */
export async function signInWithPasskey(): Promise<PasskeyResult> {
  const options = await consoleRequest('/console/api/sign-in/options', {}, LOST_QUESTION);
  if (!options.ok) return options;
  let response: unknown;
  try {
    response = await startAuthentication({ optionsJSON: options.value as never });
  } catch (error) {
    return { ok: false, message: authenticatorMessage(error, 'sign-in') };
  }
  const result = await consoleRequest<Taken>('/console/api/sign-in', { response }, LOST_QUESTION);
  if (!result.ok) return result;
  return { ok: true, needsAnotherPasskey: result.value.needsAnotherPasskey };
}

/**
 * What the server asks for a new passkey with, once the founder has confirmed it with one of theirs. A
 * browser can want a press of its own for each passkey prompt, and then refuses the second: the next
 * press goes on from here. Good for the five minutes of its challenge.
 */
let confirmed: { options: unknown; until: number } | null = null;
const CONFIRMED_MS = 4 * 60_000;

/**
 * Registers a passkey: through a one-time `link` (an invite or recovery, which also signs in), or
 * as the signed-in founder's next passkey, which takes one that they have first.
 */
export async function registerPasskey(input: {
  link?: string;
  name?: string;
}): Promise<PasskeyResult> {
  const linkPart = input.link ? { link: input.link } : {};
  const path = '/console/api/passkeys/options';
  let options = !input.link && confirmed && confirmed.until > Date.now() ? confirmed.options : null;
  if (!options) {
    const asked = input.link
      ? await consoleRequest<unknown>(path, linkPart, LOST_QUESTION)
      : await confirmedRequest<unknown>(path);
    if (!asked.ok) return asked;
    options = asked.value;
    if (!input.link) confirmed = { options, until: Date.now() + CONFIRMED_MS };
  }
  let response: unknown;
  try {
    response = await startRegistration({ optionsJSON: options as never });
  } catch (error) {
    return { ok: false, message: authenticatorMessage(error, 'register') };
  }
  // Its challenge works once, whatever the server makes of the answer.
  confirmed = null;
  const name = input.name?.trim();
  const result = await consoleRequest<Taken>('/console/api/passkeys', {
    ...linkPart,
    ...(name ? { name } : {}),
    response,
  });
  if (!result.ok) return result;
  return { ok: true, needsAnotherPasskey: result.value.needsAnotherPasskey };
}

/**
 * Makes a change that a founder confirms with their passkey (design 8.2). The route first refuses it
 * and says what the passkey has to sign; once it has, the same change goes out again with the
 * signature, which is good for nothing else (`askPasskey` on the server).
 */
export async function confirmedRequest<T, E extends RouteError = RouteError>(
  path: string,
  body: Readonly<Record<string, unknown>> = {},
): Promise<ConsoleAnswer<T, E>> {
  const asked = await consoleRequest<T, E & { options?: unknown }>(path, body, LOST_QUESTION);
  if (asked.ok || asked.code !== 'passkey_needed') return asked;
  let passkey: unknown;
  try {
    passkey = await startAuthentication({ optionsJSON: asked.error?.options as never });
  } catch (error) {
    const message = authenticatorMessage(error, 'confirm');
    return { ok: false, code: 'passkey_not_used', message, error: null };
  }
  return consoleRequest<T, E>(path, { ...body, passkey });
}
