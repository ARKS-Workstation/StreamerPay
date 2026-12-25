import { verifyTurnstile, type TurnstileResult } from '@sp/integrations';

import { turnstileSettings } from './bot-check';
import { webPublicOrigin } from './env';

/** Says whether a form's token is good: made on our site, for that form, and not used before. */
export type CheckBot = (token: string | null, ip: string | null) => Promise<TurnstileResult>;

/** The check of the form that goes by `action`, which asks Cloudflare (plan 3.10). */
export const botCheckOf =
  (action: string): CheckBot =>
  async (token, ip) => {
    const { TURNSTILE_SECRET_KEY: secret, TURNSTILE_ORIGIN: origin } = turnstileSettings();
    if (!secret) return { success: false, reason: 'misconfigured' };
    return verifyTurnstile(token, {
      secret,
      remoteIp: ip,
      expectedAction: action,
      expectedHostname: new URL(webPublicOrigin()).hostname,
      ...(origin ? { origin } : {}),
    });
  };
