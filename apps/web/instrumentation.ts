/**
 * Server start-up (Next.js instrumentation): Sentry starts only when SENTRY_DSN is set (plan 3.8),
 * and server errors are reported with the request's ID. Everything runs on the Node.js runtime
 * only: each import sits in a `NEXT_RUNTIME === 'nodejs'` branch, which the Edge bundle drops.
 */
let started = false;

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startSentry } = await import('@sp/integrations');
    const { webEnvironment } = await import('./lib/env');
    const env = webEnvironment();
    started = startSentry({ dsn: env.SENTRY_DSN, environment: env.APP_ENV, service: 'web' });
  }
}

export async function onRequestError(
  error: unknown,
  request: { path: string; method: string; headers: Record<string, string | string[] | undefined> },
): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs' && started) {
    const { reportError } = await import('@sp/integrations');
    const requestId = request.headers['x-request-id'];
    reportError(error, {
      method: request.method,
      requestId: typeof requestId === 'string' ? requestId : 'none',
    });
  }
}
