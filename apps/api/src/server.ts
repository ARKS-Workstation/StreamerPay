import { type TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { DEV_PUBLIC_ORIGIN } from '@sp/config';
import type { RateLimiter, SessionStore, SwitchReader } from '@sp/db';
import {
  acceptRequestId,
  clientIp,
  createLogger,
  REQUEST_ID_HEADER,
  type DestinationStream,
} from '@sp/domain';
import { redactTokenUrl } from '@sp/integrations';
import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyRequest,
  type RawServerDefault,
} from 'fastify';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Type } from 'typebox';

import { chatScope } from './chat';
import { installErrorHandling, type ErrorReporter } from './errors';
import { gameScope, type GameScopeOptions } from './game/scope';
import { overlayScope } from './overlay';
import { installSessions } from './sessions';
import { webhookScope } from './webhooks';

declare module 'fastify' {
  interface FastifyRequest {
    /** From the trusted proxy header only (plan 3.6); null when there is none. Hash before storing. */
    clientIp: string | null;
  }
  interface FastifyInstance {
    switches: SwitchReader | null;
  }
}

/** The api service: Fastify with TypeBox schemas as route types. */
export type ApiServer = FastifyInstance<
  RawServerDefault,
  IncomingMessage,
  ServerResponse,
  FastifyBaseLogger,
  TypeBoxTypeProvider
>;

export interface ServerOptions {
  logLevel?: string;
  /** Where log lines go; stdout by default. */
  logStream?: DestinationStream;
  /** TRUSTED_PROXY_HEADER: the proxy header that carries the client's address. */
  trustedProxyHeader?: string | undefined;
  /** The shared limiter routes use through `rateLimited()` (plan 3.10). */
  rateLimiter?: RateLimiter;
  /** Cookie sessions (plan 3.4 Auth), for `requireSession()` and `startSession()`. */
  sessions?: SessionStore;
  /** PUBLIC_ORIGIN: the one origin a state-changing request may come from (CSRF). */
  publicOrigin?: string;
  /** The kill switches, cached (plan 3.8): routes check `app.switches.isPaused(...)`. */
  switches?: SwitchReader;
  /** Called for every 5xx, for Sentry when it started. */
  reportError?: ErrorReporter;
  /** Webhook routes, registered under /webhooks with raw bodies. */
  webhooks?: (scope: ApiServer) => void;
  /** The game API, under /v1/game (plan 8). */
  game?: GameScopeOptions;
  /** What streamers' chat bots ask for, under /chat (plan 9.8). */
  chat?: (scope: ApiServer) => void;
  /** The stream overlay, under /o (plan 9.7). */
  overlay?: (scope: ApiServer) => void;
  /** Extra routes (tests). */
  routes?: (app: ApiServer) => void;
}

const firstHeader = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

/** Log lines name the route, never a token in it, and never the client's address (plan 9.7). */
function serializeRequest(request: FastifyRequest) {
  return { method: request.method, url: redactTokenUrl(request.url) };
}

/** Builds the api service without starting it, so tests can call it through `inject`. */
export function buildServer(options: ServerOptions = {}): ApiServer {
  const logger = createLogger(
    {
      level: options.logLevel ?? 'info',
      base: { service: 'api' },
      serializers: { req: serializeRequest },
    },
    options.logStream,
  );
  const app = Fastify({
    loggerInstance: logger as FastifyBaseLogger,
    // Behind App Platform's proxy, which sets the client address header (plan 3.6).
    trustProxy: Boolean(options.trustedProxyHeader),
    requestIdHeader: false,
    logController: new LogController({ requestIdLogLabel: 'requestId' }),
    genReqId: (request) => acceptRequestId(firstHeader(request.headers[REQUEST_ID_HEADER])),
  }).withTypeProvider<TypeBoxTypeProvider>();

  app.decorate('rateLimiter', options.rateLimiter ?? null);
  app.decorate('switches', options.switches ?? null);
  app.decorateRequest('clientIp', null);
  app.addHook('onRequest', async (request, reply) => {
    request.clientIp = clientIp(
      (name) => firstHeader(request.headers[name]),
      options.trustedProxyHeader,
    );
    reply.header(REQUEST_ID_HEADER, request.id);
  });

  installErrorHandling(app, options.reportError);
  installSessions(app, options.sessions, [options.publicOrigin ?? DEV_PUBLIC_ORIGIN]);

  // Liveness (plan 3.8): /healthz for App Platform's health check, which reaches the component
  // directly, and /v1/healthz for the uptime monitor, which comes through the ingress and so only
  // reaches the api under /v1, /webhooks, /chat and /o.
  for (const path of ['/healthz', '/v1/healthz']) {
    app.get(
      path,
      { schema: { response: { 200: Type.Object({ status: Type.Literal('ok') }) } } },
      async (_request, reply) => {
        reply.header('cache-control', 'no-store');
        return { status: 'ok' as const };
      },
    );
  }

  if (options.webhooks) app.register(webhookScope(options.webhooks), { prefix: '/webhooks' });
  if (options.game) app.register(gameScope(options.game), { prefix: '/v1/game' });
  if (options.chat) app.register(chatScope(options.chat), { prefix: '/chat' });
  if (options.overlay) app.register(overlayScope(options.overlay), { prefix: '/o' });
  options.routes?.(app);
  return app;
}
