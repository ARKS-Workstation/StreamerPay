import {
  baseEnvironmentSchema,
  buildsEnvironmentSchema,
  crashLogsEnvironmentSchema,
  licenceEnvironmentSchema,
  loadEnvironment,
  publicOrigin,
  stripeWebhookEnvironmentSchema,
  twitchWebhookEnvironmentSchema,
  youTubeWebhookEnvironmentSchema,
} from '@sp/config';
import {
  createRateLimiter,
  createSessionStore,
  createSwitchReader,
  pgBossPolicy,
  postgresSsl,
  RESEND_EVENT_JOB,
  RESEND_EVENT_POLICY,
  STRIPE_EVENT_JOB,
  STRIPE_EVENT_POLICY,
  TWITCH_EVENT_JOB,
  TWITCH_EVENT_POLICY,
  YOUTUBE_NOTICE_JOB,
  YOUTUBE_NOTICE_POLICY,
} from '@sp/db';
import { createLogger, loadKeyrings, rateLimitHash } from '@sp/domain';
import { loadLicenceKeys } from '@sp/domain/game';
import {
  buildsStorage,
  crashLogsStorage,
  isSvixSecret,
  reportError,
  startSentry,
} from '@sp/integrations';
import { overlayPage } from '@sp/overlay/page';
import postgres from 'postgres';
import { z } from 'zod';

import { chatCommands } from './chat';
import { gameApi } from './game';
import { currentEula } from './game/eula';
import { overlayRoutes } from './overlay';
import { startJobQueue } from './queue';
import { resendWebhook } from './resend-webhook';
import { buildServer } from './server';
import { stripeWebhook } from './stripe-webhook';
import { twitchWebhook } from './twitch-webhook';
import { youTubeWebhook } from './youtube-webhook';

const env = loadEnvironment(
  baseEnvironmentSchema.extend({
    PORT: z.coerce.number().int().min(1).max(65_535).default(3001),
    HOST: z.string().default('0.0.0.0'),
    /** Resend's webhook signing secret; the webhook exists only with it (required on staging and production). */
    RESEND_WEBHOOK_SECRET: z
      .string()
      .regex(/^whsec_[A-Za-z0-9+/]{16,}={0,2}$/, 'a Svix signing secret (whsec_...)')
      .optional(),
  }),
);
if (!env.RESEND_WEBHOOK_SECRET && (env.APP_ENV === 'staging' || env.APP_ENV === 'production')) {
  throw new Error('RESEND_WEBHOOK_SECRET is not set');
}
// The same rule the verifier applies, so a secret it would refuse stops start-up instead of
// failing every webhook.
if (env.RESEND_WEBHOOK_SECRET && !isSvixSecret(env.RESEND_WEBHOOK_SECRET)) {
  throw new Error('RESEND_WEBHOOK_SECRET is malformed: a Svix signing secret of at least 16 bytes');
}
// Twitch's webhook and YouTube's, too, exist only with their secret (required in production, plan
// 10.1, 10.2).
const { TWITCH_EVENTSUB_SECRET: twitchSecret } = loadEnvironment(twitchWebhookEnvironmentSchema);
const { YOUTUBE_WEBSUB_SECRET: youTubeSecret } = loadEnvironment(youTubeWebhookEnvironmentSchema);
// Stripe's exists once the owners have an account there (M2.0); until then nothing is sold.
const { STRIPE_WEBHOOK_SECRET: stripeSecret } = loadEnvironment(stripeWebhookEnvironmentSchema);

const keyrings = loadKeyrings();
const licenceKeys = loadLicenceKeys(loadEnvironment(licenceEnvironmentSchema));
const eula = currentEula(publicOrigin(env));
const builds = buildsStorage(loadEnvironment(buildsEnvironmentSchema));
const crashLogs = crashLogsStorage(loadEnvironment(crashLogsEnvironmentSchema));
// Through App Platform's connection pool (PgBouncer, transaction mode): no prepared statements (3.6).
// TLS is verified against the cluster's CA certificate wherever one is bound (3.6).
const sql = postgres(env.DATABASE_URL, {
  prepare: false,
  max: 5,
  ssl: postgresSsl(env.DATABASE_CA_CERT),
  onnotice: () => undefined,
});

const sentry = startSentry({ dsn: env.SENTRY_DSN, environment: env.APP_ENV, service: 'api' });
const queueLog = createLogger({
  level: env.LOG_LEVEL,
  base: { service: 'api', component: 'pg-boss' },
});
const queue = await startJobQueue(
  env.DATABASE_URL,
  [
    { name: RESEND_EVENT_JOB, policy: pgBossPolicy(RESEND_EVENT_POLICY) },
    { name: TWITCH_EVENT_JOB, policy: pgBossPolicy(TWITCH_EVENT_POLICY) },
    { name: YOUTUBE_NOTICE_JOB, policy: pgBossPolicy(YOUTUBE_NOTICE_POLICY) },
    { name: STRIPE_EVENT_JOB, policy: pgBossPolicy(STRIPE_EVENT_POLICY) },
  ],
  {
    ...(env.DATABASE_CA_CERT ? { ca: env.DATABASE_CA_CERT } : {}),
    // Logged and reported, never fatal: pg-boss reconnects once the database is back.
    onError: (error) => {
      queueLog.error({ err: error }, 'queue error');
      if (sentry) reportError(error, { component: 'pg-boss' });
    },
  },
);
const resendSecret = env.RESEND_WEBHOOK_SECRET;
const app = buildServer({
  logLevel: env.LOG_LEVEL,
  trustedProxyHeader: env.TRUSTED_PROXY_HEADER,
  rateLimiter: createRateLimiter(sql, (scope, value) =>
    rateLimitHash(keyrings.ipHash, scope, value),
  ),
  sessions: createSessionStore(sql),
  switches: createSwitchReader(sql),
  webhooks: (scope) => {
    if (resendSecret) resendWebhook({ sql, queue, secret: resendSecret })(scope);
    if (twitchSecret) twitchWebhook({ sql, queue, secret: twitchSecret })(scope);
    if (youTubeSecret) youTubeWebhook({ sql, queue, secret: youTubeSecret })(scope);
    if (stripeSecret) stripeWebhook({ sql, queue, secret: stripeSecret })(scope);
  },
  publicOrigin: publicOrigin(env),
  chat: chatCommands({ sql, publicOrigin: publicOrigin(env) }),
  overlay: overlayRoutes({ sql, sealing: keyrings.sealing, page: overlayPage }),
  ...(licenceKeys
    ? {
        game: gameApi({
          sql,
          sealing: keyrings.sealing,
          publicOrigin: publicOrigin(env),
          eula,
          builds,
          crashLogs,
          keys: licenceKeys,
        }),
      }
    : {}),
  ...(sentry ? { reportError } : {}),
});
if (licenceKeys) {
  app.log.info({ licenceKey: licenceKeys.key.kid, eula: eula.version }, 'serving the game API');
  if (!builds) app.log.warn('BUILDS_ACCESS_KEY_ID is not set: games cannot get a download');
  if (!crashLogs) app.log.warn('CRASH_LOGS_ACCESS_KEY_ID is not set: games keep their crash logs');
} else {
  app.log.warn('LICENCE_SIGNING_KEY is not set: the game API is off (docs/key-ceremony.md)');
}

if (!stripeSecret) {
  app.log.warn('STRIPE_WEBHOOK_SECRET is not set: no payment is heard of (docs/secrets.md)');
}

const shutdown = async () => {
  await app.close();
  await queue.stop();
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
