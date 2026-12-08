import { z } from 'zod';

/** Settings every service reads, database or not (plan 3.6, 3.8). */
export const serviceEnvironmentSchema = z.object({
  APP_ENV: z.enum(['development', 'test', 'staging', 'production']),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  /** Sentry starts only when this is set. */
  SENTRY_DSN: z.url({ protocol: /^https$/ }).optional(),
  /**
   * The header App Platform's proxy sets to the client's address (plan 3.6: verify the exact name).
   * Unset, no client IP is read at all, so nothing ever hashes the proxy's own address.
   */
  TRUSTED_PROXY_HEADER: z
    .string()
    .regex(/^[a-z0-9-]{1,64}$/, 'a lowercase header name')
    .optional(),
});

/** Settings every service with a database reads. Each app extends this with its own. */
export const baseEnvironmentSchema = serviceEnvironmentSchema.extend({
  DATABASE_URL: z
    .url({ protocol: /^postgres(ql)?$/ })
    .describe('PostgreSQL connection URL, postgres://user:password@host:port/database'),
});

export type ServiceEnvironment = z.infer<typeof serviceEnvironmentSchema>;

export type BaseEnvironment = z.infer<typeof baseEnvironmentSchema>;

export class EnvironmentError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Missing or malformed environment variables:\n- ${problems.join('\n- ')}`);
    this.name = 'EnvironmentError';
  }
}

/**
 * Reads and validates environment variables. Throws an EnvironmentError naming every missing
 * or malformed variable, so a misconfigured service stops at start-up instead of failing later.
 * Values are never echoed back, because some of them are secrets.
 */
export function loadEnvironment<S extends z.ZodType>(
  schema: S,
  source: Record<string, string | undefined> = process.env,
): z.infer<S> {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    throw new EnvironmentError(
      parsed.error.issues.map((issue) => {
        const name = issue.path.join('.') || '(environment)';
        const missing = issue.path.length > 0 && source[String(issue.path[0])] === undefined;
        return missing ? `${name} is missing` : `${name} is malformed: ${issue.message}`;
      }),
    );
  }
  return parsed.data;
}
