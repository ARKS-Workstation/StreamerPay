import { baseEnvironmentSchema, loadEnvironment, publicOrigin } from '@sp/config';
import { createRateLimiter, createSessionStore, createSwitchReader } from '@sp/db';
import { loadKeyrings, rateLimitHash } from '@sp/domain';
import { reportError, startSentry } from '@sp/integrations';
import postgres from 'postgres';
import { z } from 'zod';

import { buildServer } from './server';

const env = loadEnvironment(
  baseEnvironmentSchema.extend({
    PORT: z.coerce.number().int().min(1).max(65_535).default(3001),
    HOST: z.string().default('0.0.0.0'),
  }),
);

const keyrings = loadKeyrings();
// Through App Platform's connection pool (PgBouncer, transaction mode): no prepared statements (3.6).
const sql = postgres(env.DATABASE_URL, { prepare: false, max: 5, onnotice: () => undefined });

const sentry = startSentry({ dsn: env.SENTRY_DSN, environment: env.APP_ENV, service: 'api' });
const app = buildServer({
  logLevel: env.LOG_LEVEL,
  trustedProxyHeader: env.TRUSTED_PROXY_HEADER,
  rateLimiter: createRateLimiter(sql, (scope, value) =>
    rateLimitHash(keyrings.ipHash, scope, value),
  ),
  sessions: createSessionStore(sql),
  switches: createSwitchReader(sql),
  publicOrigin: publicOrigin(env),
  ...(sentry ? { reportError } : {}),
});

const shutdown = async () => {
  await app.close();
  await sql.end({ timeout: 5 });
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());

try {
  await app.listen({ port: env.PORT, host: env.HOST });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
