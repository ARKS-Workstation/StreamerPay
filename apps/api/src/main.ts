import { loadEnvironment, serviceEnvironmentSchema } from '@sp/config';
import { reportError, startSentry } from '@sp/integrations';
import { z } from 'zod';

import { buildServer } from './server';

const env = loadEnvironment(
  serviceEnvironmentSchema.extend({
    PORT: z.coerce.number().int().min(1).max(65_535).default(3001),
    HOST: z.string().default('0.0.0.0'),
  }),
);

const sentry = startSentry({ dsn: env.SENTRY_DSN, environment: env.APP_ENV, service: 'api' });
const app = buildServer({
  logLevel: env.LOG_LEVEL,
  trustedProxyHeader: env.TRUSTED_PROXY_HEADER,
  ...(sentry ? { reportError } : {}),
});

const shutdown = async () => {
  await app.close();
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
