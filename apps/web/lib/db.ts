import { baseEnvironmentSchema, loadEnvironment } from '@sp/config';
import {
  createRateLimiter,
  createSessionStore,
  createSwitchReader,
  postgresSsl,
  type RateLimiter,
  type SessionStore,
  type SwitchReader,
} from '@sp/db';
import { loadKeyrings, rateLimitHash } from '@sp/domain';
import postgres from 'postgres';

let sql: postgres.Sql | undefined;
let limiter: RateLimiter | undefined;
let sessions: SessionStore | undefined;
let switches: SwitchReader | undefined;

/**
 * The web app's database client, created on first use (so /healthz and the build need no
 * database). Through App Platform's connection pool: no prepared statements (plan 3.6). TLS is
 * verified against the cluster's CA certificate wherever one is bound.
 */
export function webSql(): postgres.Sql {
  if (!sql) {
    const env = loadEnvironment(baseEnvironmentSchema);
    sql = postgres(env.DATABASE_URL, {
      prepare: false,
      max: 5,
      ssl: postgresSsl(env.DATABASE_CA_CERT),
      onnotice: () => undefined,
    });
  }
  return sql;
}

/** The shared rate limiter (plan 3.10), keyed with the IP-hash key. */
export function webRateLimiter(): RateLimiter {
  if (!limiter) {
    const keyrings = loadKeyrings();
    limiter = createRateLimiter(webSql(), (scope, value) =>
      rateLimitHash(keyrings.ipHash, scope, value),
    );
  }
  return limiter;
}

/** Cookie sessions (plan 3.4 Auth) on the shared sessions table. */
export function webSessionStore(): SessionStore {
  sessions ??= createSessionStore(webSql());
  return sessions;
}

/** The kill switches and status banner, cached (a change shows within 10 seconds; plan 3.8). */
export function webSwitches(): SwitchReader {
  switches ??= createSwitchReader(webSql());
  return switches;
}
