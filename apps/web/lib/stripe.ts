import { stripeClient, type StripeClient } from '@sp/integrations/stripe';

import { stripeSettings } from './sales';

let client: StripeClient | undefined;

/**
 * Stripe, for buyers who go on to pay (plan 6.1 step 5); null where there is no key for it. Its SDK
 * takes a while to load, so only the checkout imports this: the other pages ask `takesPayments`.
 */
export function webStripe(): StripeClient | null {
  const { STRIPE_SECRET_KEY: secretKey, STRIPE_API_ORIGIN: origin } = stripeSettings();
  if (!secretKey) return null;
  client ??= stripeClient({ secretKey, ...(origin ? { origin } : {}) });
  return client;
}
