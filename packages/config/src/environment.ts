import { z } from 'zod';

/** Settings every service reads, database or not (plan 3.6, 3.8). */
export const serviceEnvironmentSchema = z
  .object({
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
    /**
     * The site's origin as people reach it, such as https://streamerpay.com: the only origin a
     * state-changing request may come from (CSRF), and the base of links in emails. Required on
     * staging and production; development and test fall back to DEV_PUBLIC_ORIGIN.
     */
    PUBLIC_ORIGIN: z
      .url({ protocol: /^https?$/ })
      .refine((value) => URL.canParse(value) && new URL(value).origin === value, {
        message: 'an origin, with no path or trailing slash',
        // Only once it is a URL at all, so a bad value gets one message and never a crash.
        when: (payload) => payload.issues.length === 0,
      })
      .optional(),
  })
  .superRefine(
    (env, context) => {
      if (env.APP_ENV !== 'staging' && env.APP_ENV !== 'production') return;
      if (!env.PUBLIC_ORIGIN) {
        context.addIssue({
          code: 'custom',
          path: ['PUBLIC_ORIGIN'],
          message: 'required on staging and production',
        });
      } else if (!env.PUBLIC_ORIGIN.startsWith('https://')) {
        context.addIssue({
          code: 'custom',
          path: ['PUBLIC_ORIGIN'],
          message: 'must be https on staging and production',
        });
      }
    },
    {
      // Checked even when other variables are wrong, so every problem is named at once.
      when: (payload) =>
        typeof payload.value === 'object' &&
        payload.value !== null &&
        !payload.issues.some((issue) =>
          ['APP_ENV', 'PUBLIC_ORIGIN'].includes(String(issue.path?.[0])),
        ),
    },
  );

/** The origin development and test use when PUBLIC_ORIGIN is not set: the web app's dev server. */
export const DEV_PUBLIC_ORIGIN = 'http://localhost:3000';

/** The site's origin: PUBLIC_ORIGIN, or the dev server's outside staging and production. */
export function publicOrigin(env: Pick<ServiceEnvironment, 'PUBLIC_ORIGIN'>): string {
  return env.PUBLIC_ORIGIN ?? DEV_PUBLIC_ORIGIN;
}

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
