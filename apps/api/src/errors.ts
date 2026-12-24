import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';

import type { ApiServer } from './server';

/** The one error shape every API response uses (plan 3.3). */
export interface ErrorBody {
  error: { code: string; message: string; requestId: string };
}

/** An expected error a route raises on purpose, with its status and a stable code. */
export class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    /** Sent as `Retry-After`. */
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

const CODES: Record<number, string> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  405: 'method_not_allowed',
  409: 'conflict',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
  422: 'unprocessable',
  429: 'rate_limited',
};

export type ErrorReporter = (error: unknown, context: Record<string, string>) => void;

function send(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  code: string,
  message: string,
) {
  const body: ErrorBody = { error: { code, message, requestId: request.id } };
  return reply.status(status).send(body);
}

/** Installs the error and not-found handlers. A 5xx never shows its cause and is reported. */
export function installErrorHandling(app: ApiServer, report: ErrorReporter | undefined): void {
  app.setErrorHandler((error: FastifyError | ApiError | Error, request, reply) => {
    if (error instanceof ApiError) {
      if (error.retryAfterSeconds !== undefined) {
        reply.header('retry-after', String(error.retryAfterSeconds));
      }
      return send(reply, request, error.statusCode, error.code, error.message);
    }
    const fastifyError = error as FastifyError;
    if (fastifyError.validation) {
      return send(reply, request, 400, 'invalid_request', fastifyError.message);
    }
    const status = fastifyError.statusCode ?? 500;
    if (status >= 400 && status < 500) {
      return send(reply, request, status, CODES[status] ?? 'bad_request', fastifyError.message);
    }
    request.log.error({ err: error }, 'request failed');
    report?.(error, {
      requestId: request.id,
      method: request.method,
      route: request.routeOptions.url ?? 'unknown',
    });
    return send(reply, request, 500, 'internal_error', 'Something went wrong on our side.');
  });
  app.setNotFoundHandler((request, reply) =>
    send(reply, request, 404, 'not_found', 'No such endpoint.'),
  );
}
