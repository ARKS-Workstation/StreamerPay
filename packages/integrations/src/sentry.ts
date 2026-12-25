import * as Sentry from '@sentry/node';

/** Error reporting (plan 3.8). Each service starts it once, and only when a DSN is configured. */
export interface SentrySettings {
  dsn: string | undefined;
  environment: string;
  service: 'web' | 'api' | 'worker';
  release?: string | undefined;
}

type SentryEvent = Sentry.ErrorEvent;

/**
 * Removes what must not leave our servers (plan 3.6, 9.7, privacy rules): cookies, authorization
 * headers, the user's IP address, and the tokens in `/o`, `/join`, `/unsubscribe` and
 * `/notify/confirm` URLs.
 */
export function scrubEvent(event: SentryEvent): SentryEvent {
  const request = event.request;
  if (request) {
    delete request.cookies;
    if (request.headers) {
      request.headers = Object.fromEntries(
        Object.entries(request.headers).filter(
          ([name]) => !/^(authorization|cookie|x-forwarded-for|do-connecting-ip)$/i.test(name),
        ),
      );
    }
    if (request.url) request.url = redactTokenUrl(request.url);
    delete request.query_string;
  }
  if (event.user) delete event.user.ip_address;
  return event;
}

/**
 * `/o#<token>`, `/o/<token>` and whatever stands behind `/o/ticket` and `/o/events`,
 * `/join?ref=...`, the `?t=<token>` of the unsubscribe pages and the notify-me confirmation, and
 * `/webhooks/youtube/<id>?hub...` keep their path but lose the token.
 */
export function redactTokenUrl(url: string): string {
  return url
    .replace(/(\/o(?:\/(?:ticket|events)(?=[?#]|$))?)([#/?][^\s]*)?$/, '$1[redacted]')
    .replace(/(\/join)(\?[^\s#]*)?/, '$1[redacted]')
    .replace(/(\/unsubscribe(?:\/[a-z-]+)*|\/notify\/confirm)(\?[^\s#]*)?/, '$1[redacted]')
    .replace(/(\/webhooks\/youtube)([/?][^\s]*)?/, '$1[redacted]');
}

/** Starts Sentry when a DSN is set; returns whether it started. */
export function startSentry(
  settings: SentrySettings,
  sdk: Pick<typeof Sentry, 'init'> = Sentry,
): boolean {
  if (!settings.dsn) return false;
  sdk.init({
    dsn: settings.dsn,
    environment: settings.environment,
    release: settings.release,
    serverName: settings.service,
    // Collect no personal data: no user info, cookies, headers, bodies or query parameters.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      // Sentry watches the Claude SDK by itself: what we ask it holds people's replies.
      genAI: { inputs: false, outputs: false },
    },
    tracesSampleRate: 0,
    beforeSend: scrubEvent,
  });
  return true;
}

/** Reports an error if Sentry was started; a no-op otherwise. */
export function reportError(error: unknown, context: Record<string, string> = {}): void {
  Sentry.captureException(error, { tags: context });
}

/**
 * Reports an alert incident as a Sentry message, grouped by its key, if Sentry was started; a
 * no-op otherwise. Sentry's alert rules push it to the founders' phones (M0.36).
 */
export function reportAlert(alert: { key: string; title: string }): void {
  Sentry.captureMessage(alert.title, {
    level: 'error',
    fingerprint: ['alert', alert.key],
    tags: { alert: alert.key },
  });
}
