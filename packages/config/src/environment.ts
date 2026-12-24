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

/**
 * A sender as Resend takes it: `Display name <local@sub.domain>`. The display name holds no
 * RFC 5322 specials (no comma to split it into two mailboxes, no @ to hide a second address).
 */
const mailbox = z
  .string()
  .regex(
    /^[^<>()[\]:;@\\,."\r\n]{1,64} <[a-z0-9._+-]+@([a-z0-9-]+\.)+[a-z]{2,}>$/,
    'a sender such as StreamerPay <hello@mail.example.com>',
  );

/** The domain of the address inside the angle brackets. */
const domainOf = (sender: string): string => {
  const address = /<([^>]+)>$/.exec(sender)?.[1] ?? '';
  return address.slice(address.lastIndexOf('@') + 1);
};

/**
 * The company identity (plan 3.7, design 7.3): every commercial email and the public footer
 * carry the legal name and postal address. The owners provide these values (docs/secrets.md).
 */
function companyEnvironmentSchemaShape() {
  return z.object({
    COMPANY_LEGAL_NAME: z.string().trim().min(1).max(120),
    /** One line, as it appears in every email footer: street, city, postcode, country. */
    COMPANY_POSTAL_ADDRESS: z
      .string()
      .trim()
      .min(10)
      .max(300)
      .regex(/^[^\r\n]+$/, 'one line')
      // As it reads in the plain-text part, which collapses runs of spaces and tabs.
      .transform((value) => value.replace(/\s+/g, ' ')),
  });
}

export const companyEnvironmentSchema = companyEnvironmentSchemaShape();

export type CompanyEnvironment = z.infer<typeof companyEnvironmentSchema>;

/**
 * What sending email needs (plan 3.7): the company identity every commercial email carries, and
 * one sender per stream, on two different subdomains, so complaints about lead mail never hurt
 * sign-in codes and receipts. The owners provide these values (docs/secrets.md).
 */
export const emailEnvironmentSchema = companyEnvironmentSchemaShape()
  .extend({
    EMAIL_FROM_TRANSACTIONAL: mailbox,
    EMAIL_FROM_LEAD: mailbox,
    /** Unset only where mail goes to the in-memory transport (development and tests). */
    RESEND_API_KEY: z
      .string()
      .regex(/^re_[A-Za-z0-9_]{8,}$/, 'a Resend API key')
      .optional(),
  })
  .superRefine((env, context) => {
    if (domainOf(env.EMAIL_FROM_TRANSACTIONAL) === domainOf(env.EMAIL_FROM_LEAD)) {
      context.addIssue({
        code: 'custom',
        path: ['EMAIL_FROM_LEAD'],
        message: 'must use a different subdomain from EMAIL_FROM_TRANSACTIONAL',
      });
    }
  });

export type EmailEnvironment = z.infer<typeof emailEnvironmentSchema>;

/** The company identity every commercial email carries (plan 3.7). */
export interface CompanyIdentity {
  legalName: string;
  postalAddress: string;
}

export function companyIdentity(env: CompanyEnvironment): CompanyIdentity {
  return { legalName: env.COMPANY_LEGAL_NAME, postalAddress: env.COMPANY_POSTAL_ADDRESS };
}

/**
 * The managed cluster's CA certificate (App Platform's `${db.CA_CERT}`), so every connection
 * verifies the server (plan 3.6). Required on staging and production.
 */
export const databaseCaCert = z
  .string()
  .regex(/-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/, 'a PEM certificate')
  .optional();

/**
 * Where the weekly database dump goes, and what reads it back (plan 3.1, 3.9). In staging and
 * production the backups bucket on Spaces, with its own credentials; in development and tests a
 * local directory may stand in. BACKUP_DATABASE_URL is a direct connection (not the pool) with
 * read access to every table, which pg_dump needs.
 */
export const backupEnvironmentSchema = z.object({
  BACKUP_DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }).optional(),
  /** The dump and the drill verify the server against it, as the apps do. */
  DATABASE_CA_CERT: databaseCaCert,
  /** For example https://ams3.digitaloceanspaces.com. */
  SPACES_ENDPOINT: z.url({ protocol: /^https$/ }).optional(),
  /** The SDK needs a region name; Spaces documents us-east-1 with a regional endpoint. */
  SPACES_REGION: z
    .string()
    .regex(/^[a-z0-9-]{2,32}$/)
    .default('us-east-1'),
  BACKUPS_BUCKET: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/, 'a bucket name')
    .optional(),
  BACKUPS_ACCESS_KEY_ID: z.string().min(10).optional(),
  BACKUPS_SECRET_KEY: z.string().min(20).optional(),
  /** Development and tests only: a directory standing in for the buckets. */
  LOCAL_STORAGE_DIR: z.string().min(1).optional(),
  /** Where pg_dump and pg_restore are, if not on PATH. */
  PG_BIN_DIR: z.string().min(1).optional(),
});

export type BackupEnvironment = z.infer<typeof backupEnvironmentSchema>;

/** The origin development and test use when PUBLIC_ORIGIN is not set: the web app's dev server. */
export const DEV_PUBLIC_ORIGIN = 'http://localhost:3000';

/** The site's origin: PUBLIC_ORIGIN, or the dev server's outside staging and production. */
export function publicOrigin(env: Pick<ServiceEnvironment, 'PUBLIC_ORIGIN'>): string {
  return env.PUBLIC_ORIGIN ?? DEV_PUBLIC_ORIGIN;
}

/** Settings every service with a database reads. Each app extends this with its own. */
export const baseEnvironmentSchema = serviceEnvironmentSchema
  .extend({
    DATABASE_URL: z
      .url({ protocol: /^postgres(ql)?$/ })
      .describe('PostgreSQL connection URL, postgres://user:password@host:port/database'),
    DATABASE_CA_CERT: databaseCaCert,
  })
  .superRefine(
    (env, context) => {
      if ((env.APP_ENV === 'staging' || env.APP_ENV === 'production') && !env.DATABASE_CA_CERT) {
        context.addIssue({
          code: 'custom',
          path: ['DATABASE_CA_CERT'],
          message: 'required on staging and production',
        });
      }
    },
    {
      when: (payload) =>
        typeof payload.value === 'object' &&
        payload.value !== null &&
        !payload.issues.some((issue) =>
          ['APP_ENV', 'DATABASE_CA_CERT'].includes(String(issue.path?.[0])),
        ),
    },
  );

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
 * Values are never echoed back, because some of them are secrets. An empty value counts as unset:
 * a secret declared in App Platform but not filled in (such as SENTRY_DSN before Sentry exists)
 * arrives empty, and an optional setting should then be off, not malformed.
 */
export function loadEnvironment<S extends z.ZodType>(
  schema: S,
  environment: Record<string, string | undefined> = process.env,
): z.infer<S> {
  const source = Object.fromEntries(
    Object.entries(environment).filter(([, value]) => value !== undefined && value !== ''),
  );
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

/**
 * A platform's sign-in settings (plan 9.1): the client ID and secret of the application the owners
 * register with it (M1a.43), and the origins that point sign-in at a stand-in for the platform
 * (the UI checks). The pair is required in production, and the origins are refused there;
 * elsewhere, unset turns that platform's button into a "not available" message.
 */
function platformRules(names: { id: string; secret: string; origins: readonly string[] }) {
  return (env: Record<string, string | undefined>, context: z.RefinementCtx) => {
    const refuse = (name: string, message: string) => {
      context.addIssue({ code: 'custom', path: [name], message });
    };
    if (Boolean(env[names.id]) !== Boolean(env[names.secret])) {
      refuse(env[names.id] ? names.secret : names.id, 'set with the other credential');
    }
    if (env.APP_ENV !== 'production') return;
    if (!env[names.id]) refuse(names.id, 'required in production');
    for (const name of names.origins) if (env[name]) refuse(name, 'not allowed in production');
  };
}

const appEnv = z.enum(['development', 'test', 'staging', 'production']);
const standInOrigin = z.url({ protocol: /^https?$/ }).optional();

/** Twitch sign-in; its redirect URL is `${PUBLIC_ORIGIN}/auth/twitch/callback`. */
export const twitchEnvironmentSchema = z
  .object({
    APP_ENV: appEnv,
    TWITCH_CLIENT_ID: z
      .string()
      .regex(/^[A-Za-z0-9]{10,64}$/, 'a Twitch client ID')
      .optional(),
    TWITCH_CLIENT_SECRET: z.string().min(20).max(128).optional(),
    TWITCH_ID_ORIGIN: standInOrigin,
    TWITCH_API_ORIGIN: standInOrigin,
  })
  .superRefine(
    platformRules({
      id: 'TWITCH_CLIENT_ID',
      secret: 'TWITCH_CLIENT_SECRET',
      origins: ['TWITCH_ID_ORIGIN', 'TWITCH_API_ORIGIN'],
    }),
  );

export type TwitchEnvironment = z.infer<typeof twitchEnvironmentSchema>;

/** Google sign-in; its redirect URL is `${PUBLIC_ORIGIN}/auth/google/callback`. */
export const googleEnvironmentSchema = z
  .object({
    APP_ENV: appEnv,
    GOOGLE_CLIENT_ID: z
      .string()
      .regex(/^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/, 'a Google OAuth client ID')
      .optional(),
    GOOGLE_CLIENT_SECRET: z.string().min(20).max(128).optional(),
    GOOGLE_AUTH_ORIGIN: standInOrigin,
    GOOGLE_TOKEN_ORIGIN: standInOrigin,
  })
  .superRefine(
    platformRules({
      id: 'GOOGLE_CLIENT_ID',
      secret: 'GOOGLE_CLIENT_SECRET',
      origins: ['GOOGLE_AUTH_ORIGIN', 'GOOGLE_TOKEN_ORIGIN'],
    }),
  );

export type GoogleEnvironment = z.infer<typeof googleEnvironmentSchema>;

/**
 * The YouTube Data API key (plan 9.1, 10.2), from the owners' Google Cloud project: public data
 * only. Required in production; elsewhere, unset makes the YouTube channel check say it is not
 * switched on. `YOUTUBE_API_ORIGIN` points it at the UI checks' stand-in; never in production.
 */
export const youTubeEnvironmentSchema = z
  .object({
    APP_ENV: appEnv,
    YOUTUBE_API_KEY: z
      .string()
      .regex(/^[A-Za-z0-9_-]{20,100}$/, 'a Google API key')
      .optional(),
    YOUTUBE_API_ORIGIN: standInOrigin,
  })
  .superRefine(
    platformRules({
      id: 'YOUTUBE_API_KEY',
      secret: 'YOUTUBE_API_KEY',
      origins: ['YOUTUBE_API_ORIGIN'],
    }),
  );

export type YouTubeEnvironment = z.infer<typeof youTubeEnvironmentSchema>;
