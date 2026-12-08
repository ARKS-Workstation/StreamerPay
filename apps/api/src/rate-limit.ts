import type { RateLimitedRoute } from '@sp/config';
import type { RateLimiter } from '@sp/db';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { ApiError } from './errors';

declare module 'fastify' {
  interface FastifyInstance {
    rateLimiter: RateLimiter | null;
  }
}

/**
 * A preHandler that applies a route's limits (plan 3.10) by client IP and, if `account` names one,
 * by account; over a limit it answers 429 with Retry-After in the shared error format.
 */
export function rateLimited(
  route: RateLimitedRoute,
  account?: (request: FastifyRequest) => string | null | undefined,
) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const limiter = request.server.rateLimiter;
    if (!limiter) throw new Error('rateLimited() needs a rate limiter: pass one to buildServer');
    const result = await limiter.check(route, {
      ip: request.clientIp,
      account: account?.(request) ?? null,
    });
    if (!result.allowed) {
      reply.header('retry-after', String(result.retryAfterSeconds));
      throw new ApiError(429, 'rate_limited', 'Too many requests. Please try again later.');
    }
  };
}
