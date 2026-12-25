import type { Alerter } from '@sp/db';
import {
  STRIPE_EVENTS,
  type StripeClient,
  type WebhookEndpointFacts,
} from '@sp/integrations/stripe';

import { defineJob } from './jobs';

/**
 * Whether Stripe still tells us what happens to our payments (plan 3.8). It switches an endpoint off
 * by itself after days of failures, and somebody can change or delete one in its dashboard; either
 * way a buyer pays and hears nothing from us, and no log of ours says so. So the worker asks.
 */

export const STRIPE_ENDPOINT_JOB = 'stripe-endpoint-check';
const ALERTS = 'stripe_endpoint:';

export type StripeEndpointState = 'well' | 'missing' | 'disabled' | 'events';

/** What is wrong with the endpoint at `url`, and which of our event types it does not ask for. */
function judge(
  endpoints: readonly WebhookEndpointFacts[],
  url: string,
): { state: StripeEndpointState; notSent: string[] } {
  const ours = endpoints.filter((endpoint) => endpoint.url === url);
  const working = ours.filter(({ enabled }) => enabled);
  if (working.length === 0) return { state: ours.length > 0 ? 'disabled' : 'missing', notSent: [] };
  const sent = new Set(working.flatMap(({ events }) => events));
  const notSent = sent.has('*') ? [] : STRIPE_EVENTS.filter((type) => !sent.has(type));
  return { state: notSent.length > 0 ? 'events' : 'well', notSent };
}

const TITLES: Record<Exclude<StripeEndpointState, 'well'>, string> = {
  missing: 'Stripe has no webhook endpoint for our address: we hear of no payment',
  disabled: 'Stripe has switched off our webhook endpoint: we hear of no payment',
  events: 'Stripe does not send us every event we need',
};

const FIXES: Record<Exclude<StripeEndpointState, 'well'>, string> = {
  missing:
    'In Stripe: Developers, Webhooks, add this address with the event types of STRIPE_EVENTS, and set its signing secret as STRIPE_WEBHOOK_SECRET on the api.',
  disabled:
    'In Stripe: Developers, Webhooks, see why its deliveries failed, then switch the endpoint on again. Events of the last days can be sent again there.',
  events: 'In Stripe: Developers, Webhooks, add these event types to the endpoint.',
};

/** Asks Stripe how our endpoint is, and keeps the founders' alerts in step with the answer. */
export async function checkStripeEndpoint({
  stripe,
  alerter,
  url,
}: {
  stripe: Pick<StripeClient, 'webhookEndpoints'>;
  alerter: Alerter;
  /** `${PUBLIC_ORIGIN}/webhooks/stripe`. */
  url: string;
}): Promise<StripeEndpointState> {
  const { state, notSent } = judge(await stripe.webhookEndpoints(), url);
  const now = `${ALERTS}${state}`;
  if (state !== 'well') {
    await alerter.raise({
      key: now,
      title: TITLES[state],
      detail: { address: url, ...(notSent.length > 0 ? { notSent } : {}), fix: FIXES[state] },
    });
  }
  // Another kind of trouble is another incident, so that a worse one is told as well.
  for (const { key } of await alerter.open([ALERTS])) if (key !== now) await alerter.clear(key);
  return state;
}

export const stripeEndpointJob = (deps: Parameters<typeof checkStripeEndpoint>[0]) =>
  defineJob<Record<string, never>>({
    name: STRIPE_ENDPOINT_JOB,
    cron: '27 * * * *',
    retryLimit: 3,
    retryDelaySeconds: 60,
    handler: async (_payload, { log }) => {
      const state = await checkStripeEndpoint(deps);
      if (state !== 'well') log.warn({ state }, 'our webhook endpoint at Stripe');
    },
  });
