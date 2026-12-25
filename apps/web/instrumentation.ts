/**
 * Server start-up (Next.js instrumentation): every setting, key, legal text and help page is
 * checked first (a bad one stops the server), Sentry starts only when SENTRY_DSN is set (plan 3.8),
 * and server errors are reported with the request's ID. Everything runs on the Node.js runtime
 * only: each import sits in a `NEXT_RUNTIME === 'nodejs'` branch, which the Edge bundle drops.
 */
let started = false;

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startSentry } = await import('@sp/integrations');
    const { checkWebStartup, webEnvironment } = await import('./lib/env');
    const { checkLegalTexts } = await import('./lib/legal');
    const { checkHelpPages } = await import('./lib/help');
    // Not while building: the build has none of the run-time settings. Next.js would keep a server
    // whose instrumentation failed running (answering 500), so stop it, as the api and worker stop.
    if (process.env.NEXT_PHASE !== 'phase-production-build') {
      try {
        checkWebStartup();
        checkLegalTexts(webEnvironment().APP_ENV);
        checkHelpPages();
      } catch (error) {
        console.error(error instanceof Error ? error.message : 'The web app cannot start.');
        process.exit(1);
      }
    }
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
