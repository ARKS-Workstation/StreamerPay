import { z } from 'zod';

/** Settings every service reads from its environment. Each app extends this with its own. */
export const baseEnvironmentSchema = z.object({
  APP_ENV: z.enum(['development', 'test', 'staging', 'production']),
  DATABASE_URL: z
    .url({ protocol: /^postgres(ql)?$/ })
    .describe('PostgreSQL connection URL, postgres://user:password@host:port/database'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
});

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
