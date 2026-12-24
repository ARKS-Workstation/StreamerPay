import { isTurnstileTestKey, TURNSTILE_ORIGIN } from '@sp/config';

/**
 * Server-side Cloudflare Turnstile check (plan 3.10) for the notify-me and email-code forms. The
 * secret comes only from the environment. Every token is checked with Cloudflare once: a token is
 * single-use, and a second check reports it as spent.
 */
const siteverifyUrl = (origin: string) => `${origin.replace(/\/+$/, '')}/turnstile/v0/siteverify`;

export const TURNSTILE_SITEVERIFY_URL = siteverifyUrl(TURNSTILE_ORIGIN);

/** Cloudflare's published test secrets: always pass, always fail, and "token already spent". */
export const TURNSTILE_TEST_SECRETS = {
  pass: '1x0000000000000000000000000000000AA',
  fail: '2x0000000000000000000000000000000AA',
  spent: '3x0000000000000000000000000000000AA',
} as const;

export type TurnstileFailure =
  'missing' | 'invalid' | 'spent' | 'mismatch' | 'unavailable' | 'misconfigured';

export type TurnstileResult =
  | { success: true; hostname?: string; action?: string }
  | { success: false; reason: TurnstileFailure };

export interface TurnstileOptions {
  secret: string;
  /** The client's IP, if known; Cloudflare uses it as an extra signal. */
  remoteIp?: string | null;
  /** The widget's action name, when the form sets one. Not asked of a published test secret. */
  expectedAction?: string;
  /**
   * Our own hostname, so a token minted on another site is refused. A published test secret names
   * example.com and no action, whichever widget the token came from, so it is not asked of one.
   */
  expectedHostname?: string;
  /** Default `TURNSTILE_ORIGIN`; the UI checks point it at their stand-in. */
  origin?: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

interface SiteverifyAnswer {
  success: boolean;
  'error-codes'?: string[];
  hostname?: string;
  action?: string;
}

/** Reads TURNSTILE_SECRET_KEY; a missing secret is a configuration error, never a silent pass. */
export function turnstileSecret(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const secret = env.TURNSTILE_SECRET_KEY;
  if (!secret) throw new Error('TURNSTILE_SECRET_KEY is not set');
  return secret;
}

/**
 * Checks a widget token with Cloudflare. Fails closed: if Cloudflare cannot be reached, the answer
 * is `unavailable`, and the form asks the visitor to try again rather than letting them through.
 */
export async function verifyTurnstile(
  token: string | null | undefined,
  options: TurnstileOptions,
): Promise<TurnstileResult> {
  if (!token || token.length > 2048) return { success: false, reason: 'missing' };
  const body = new URLSearchParams({ secret: options.secret, response: token });
  if (options.remoteIp) body.set('remoteip', options.remoteIp);

  let answer: SiteverifyAnswer;
  try {
    const url = siteverifyUrl(options.origin ?? TURNSTILE_ORIGIN);
    const response = await (options.fetch ?? globalThis.fetch)(url, {
      method: 'POST',
      body,
      signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
    });
    if (!response.ok) return { success: false, reason: 'unavailable' };
    answer = (await response.json()) as SiteverifyAnswer;
  } catch {
    return { success: false, reason: 'unavailable' };
  }

  const codes = answer['error-codes'] ?? [];
  if (!answer.success) {
    if (codes.includes('timeout-or-duplicate')) return { success: false, reason: 'spent' };
    if (codes.some((code) => code.includes('secret')))
      return { success: false, reason: 'misconfigured' };
    if (codes.includes('internal-error')) return { success: false, reason: 'unavailable' };
    return { success: false, reason: 'invalid' };
  }
  if (!isTurnstileTestKey(options.secret)) {
    const { expectedAction, expectedHostname } = options;
    if (
      (expectedAction && answer.action !== expectedAction) ||
      (expectedHostname && answer.hostname !== expectedHostname)
    ) {
      return { success: false, reason: 'mismatch' };
    }
  }
  return {
    success: true,
    ...(answer.hostname ? { hostname: answer.hostname } : {}),
    ...(answer.action ? { action: answer.action } : {}),
  };
}
