/**
 * @sp/integrations: clients for outside services (plan 3.2): Stripe, Resend, Claude, Twitch,
 * YouTube and IGDB as they are built, and Sentry error reporting.
 */
export {
  redactTokenUrl,
  reportError,
  scrubEvent,
  startSentry,
  type SentrySettings,
} from './sentry';
