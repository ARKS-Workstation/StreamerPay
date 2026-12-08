import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';

/**
 * Builds the api service without starting it, so tests can call it through `inject`.
 */
export function buildServer(options: FastifyServerOptions = {}): FastifyInstance {
  const app = Fastify(options);

  // Liveness check for App Platform and the uptime monitor (plan 3.8).
  app.get('/health', async () => ({ status: 'ok' }));

  return app;
}
