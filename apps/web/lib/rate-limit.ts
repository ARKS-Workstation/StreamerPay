import type { RateLimitedRoute, ServiceEnvironment } from '@sp/config';
import type { RateLimiter } from '@sp/db';
import { REQUEST_ID_HEADER } from '@sp/domain';

import { requestClientIp } from './client-ip';
import { webRateLimiter } from './db';
import { webEnvironment } from './env';

export interface RateLimitOptions {
  /** The account, email or device code to limit as well as the IP. */
  account?: (request: Request) => string | null | undefined | Promise<string | null | undefined>;
  /** Defaults to the shared Postgres-backed limiter. */
  limiter?: RateLimiter;
  /** Defaults to the web app's settings. */
  env?: Pick<ServiceEnvironment, 'TRUSTED_PROXY_HEADER'>;
}

/**
 * Wraps a Next.js route handler with a route's limits (plan 3.10): over a limit it answers 429
 * with Retry-After, in the same error format as the api.
 */
export function withRateLimit<Context>(
  route: RateLimitedRoute,
  handler: (request: Request, context: Context) => Response | Promise<Response>,
  options: RateLimitOptions = {},
) {
  return async (request: Request, context: Context): Promise<Response> => {
    const limiter = options.limiter ?? webRateLimiter();
    const ip = requestClientIp(request.headers, options.env ?? webEnvironment());
    const account = (await options.account?.(request)) ?? null;
    const result = await limiter.check(route, { ip, account });
    if (!result.allowed) {
      return Response.json(
        {
          error: {
            code: 'rate_limited',
            message: 'Too many requests. Please try again later.',
            requestId: request.headers.get(REQUEST_ID_HEADER) ?? '',
          },
        },
        {
          status: 429,
          headers: { 'Retry-After': String(result.retryAfterSeconds), 'Cache-Control': 'no-store' },
        },
      );
    }
    return handler(request, context);
  };
}
