import { z } from 'zod';

const HOST_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/;

/** Host names separated by commas, in lower case. */
const hostNames = z
  .string()
  .transform((list) => list.split(',').map((host) => host.trim().toLowerCase()))
  .refine((hosts) => hosts.every((host) => host.length <= 253 && HOST_NAME.test(host)), {
    message: 'host names separated by commas, with no scheme, port or path',
  });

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
    /**
     * More hosts of ours, such as `streamerpay.gg,play.example`, once there are any: `ourHosts`
     * takes them with PUBLIC_ORIGIN's.
     */
    OUR_HOSTS: hostNames.optional(),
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

export type CompanyEnvironment = z.infer<ReturnType<typeof companyEnvironmentSchemaShape>>;

/**
 * A made-up company fact, typed to get a server going: an example name or street, a "to be
 * decided", a template's brackets, or an address at a domain reserved for examples (RFC 2606).
 */
const PLACEHOLDER =
  /\b(?:example|exempel\w*|placeholder|sample|dummy|lorem|tbd|tbc|todo|to be (?:added|confirmed|decided)|change ?me|your (?:company|name|address))\b|x{3,}|[[\]{}<>]|(?:\.(?:example|test|invalid|localhost|local)|\bexample\.(?:com|net|org))$/i;

export const isPlaceholder = (value: string): boolean => PLACEHOLDER.test(value);

/** In production, no company setting may hold a placeholder (plan 17.2, M1a.28). */
function refusePlaceholders(env: Record<string, string | undefined>, context: z.RefinementCtx) {
  if (env.APP_ENV !== 'production') return;
  for (const [name, value] of Object.entries(env)) {
    if (!name.startsWith('COMPANY_') || value === undefined || !isPlaceholder(value)) continue;
    context.addIssue({
      code: 'custom',
      path: [name],
      message: 'still a placeholder; production needs the real one',
    });
  }
}

const oneLine = (max: number) =>
  z
    .string()
    .trim()
    .min(2)
    .max(max)
    .regex(/^[^\r\n]+$/, 'one line');

/**
 * The company as the site shows it (design 7.3, plan 17.2): in the footer, on About and Contact
 * and in the legal texts. The name, address and contact email are always needed. The rest depend
 * on where the company is registered and what the owners' lawyer decides: until one is set, the
 * draft texts show a marked blank for it, and a text that uses it cannot be final.
 */
export const siteCompanyEnvironmentSchema = companyEnvironmentSchemaShape()
  .extend({
    APP_ENV: z.enum(['development', 'test', 'staging', 'production']),
    /** Where anyone can write to the company. */
    COMPANY_CONTACT_EMAIL: z.email(),
    /** For questions about personal data; the contact email until set. */
    COMPANY_PRIVACY_EMAIL: z.email().optional(),
    /** The country the company is registered in. */
    COMPANY_COUNTRY: oneLine(60).optional(),
    COMPANY_REGISTRATION_NUMBER: oneLine(60).optional(),
    COMPANY_VAT_ID: oneLine(40).optional(),
    /** Whose law the terms follow, as the texts write it: "The law of … applies". */
    COMPANY_GOVERNING_LAW: oneLine(80).optional(),
    /** Which courts hear a dispute: "the courts of …". */
    COMPANY_COURTS: oneLine(120).optional(),
  })
  .superRefine(refusePlaceholders);

export type SiteCompanyEnvironment = z.infer<typeof siteCompanyEnvironmentSchema>;

/**
 * What sending email needs (plan 3.7): the company identity every commercial email carries, and
 * one sender per stream, on two different subdomains, so complaints about lead mail never hurt
 * sign-in codes and receipts. The owners provide these values (docs/secrets.md).
 */
export const emailEnvironmentSchema = companyEnvironmentSchemaShape()
  .extend({
    APP_ENV: z.enum(['development', 'test', 'staging', 'production']).optional(),
    /** Receipts print it: a buyer who may withdraw can do so by writing there (plan 6.1). */
    COMPANY_CONTACT_EMAIL: z.email(),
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
  })
  .superRefine(refusePlaceholders);

export type EmailEnvironment = z.infer<typeof emailEnvironmentSchema>;

/**
 * The Claude API (plan 11.3, 14.1, T30). Not required anywhere: without the key nothing is sorted by
 * itself, every reply that a person wrote waits for a founder, and the help pages have no assistant.
 * `ANTHROPIC_API_ORIGIN` points it at the UI checks' stand-in. What people write goes there, so it
 * is refused wherever somebody could write.
 */
export const claudeEnvironmentSchema = z
  .object({
    APP_ENV: z.enum(['development', 'test', 'staging', 'production']).optional(),
    ANTHROPIC_API_KEY: z
      .string()
      .regex(/^sk-ant-[A-Za-z0-9_-]{20,}$/, 'a Claude API key')
      .optional(),
    ANTHROPIC_API_ORIGIN: z.url({ protocol: /^https?$/ }).optional(),
  })
  .superRefine(({ APP_ENV: on, ANTHROPIC_API_ORIGIN: origin }, context) => {
    if (!origin || on === 'development' || on === 'test') return;
    context.addIssue({
      ...{ code: 'custom', path: ['ANTHROPIC_API_ORIGIN'] },
      message: 'allowed only in development and tests',
    });
  });

export type ClaudeEnvironment = z.infer<typeof claudeEnvironmentSchema>;

/** The company identity every commercial email carries (plan 3.7). */
export interface CompanyIdentity {
  legalName: string;
  postalAddress: string;
}

export function companyIdentity(env: CompanyEnvironment): CompanyIdentity {
  return { legalName: env.COMPANY_LEGAL_NAME, postalAddress: env.COMPANY_POSTAL_ADDRESS };
}

/** Everything the site can say about the company; null where the owners have not given it yet. */
export interface SiteCompany extends CompanyIdentity {
  contactEmail: string;
  privacyEmail: string;
  country: string | null;
  registrationNumber: string | null;
  vatId: string | null;
  governingLaw: string | null;
  courts: string | null;
}

export function siteCompany(env: SiteCompanyEnvironment): SiteCompany {
  return {
    ...companyIdentity(env),
    contactEmail: env.COMPANY_CONTACT_EMAIL,
    privacyEmail: env.COMPANY_PRIVACY_EMAIL ?? env.COMPANY_CONTACT_EMAIL,
    country: env.COMPANY_COUNTRY ?? null,
    registrationNumber: env.COMPANY_REGISTRATION_NUMBER ?? null,
    vatId: env.COMPANY_VAT_ID ?? null,
    governingLaw: env.COMPANY_GOVERNING_LAW ?? null,
    courts: env.COMPANY_COURTS ?? null,
  };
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

/**
 * The hosts that are ours, for telling whether a link leads to us (plan 10.2): PUBLIC_ORIGIN's,
 * without a `www.`, and those of OUR_HOSTS. The subdomains of each are ours too.
 */
export function ourHosts(env: Pick<ServiceEnvironment, 'PUBLIC_ORIGIN' | 'OUR_HOSTS'>): string[] {
  const { host } = new URL(publicOrigin(env));
  return [...new Set([host.replace(/^www\./, ''), ...(env.OUR_HOSTS ?? [])])];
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

/** Where Twitch serves its player for other sites. */
export const TWITCH_PLAYER_ORIGIN = 'https://player.twitch.tv';

/**
 * Twitch sign-in; its redirect URL is `${PUBLIC_ORIGIN}/auth/twitch/callback`. IGDB, where the
 * console looks games up, takes the same application (plan 10.1). `TWITCH_PLAYER_ORIGIN` points
 * the player on a live streamer's page at the UI checks' stand-in; never in production.
 */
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
    IGDB_API_ORIGIN: standInOrigin,
    TWITCH_PLAYER_ORIGIN: standInOrigin,
  })
  .superRefine(
    platformRules({
      id: 'TWITCH_CLIENT_ID',
      secret: 'TWITCH_CLIENT_SECRET',
      origins: ['TWITCH_ID_ORIGIN', 'TWITCH_API_ORIGIN', 'IGDB_API_ORIGIN', 'TWITCH_PLAYER_ORIGIN'],
    }),
  );

export type TwitchEnvironment = z.infer<typeof twitchEnvironmentSchema>;

/**
 * What the game API signs licence tokens with (plan 8.3). The key comes from the key ceremony
 * (docs/key-ceremony.md). Until it is set, the api runs without the game API. `loadLicenceKeys` in
 * `@sp/domain/game` reads the key itself.
 */
export const licenceEnvironmentSchema = z.object({
  APP_ENV: appEnv,
  LICENCE_SIGNING_KEY: z
    .string()
    .regex(
      /^[A-Za-z0-9_.-]{1,64}:[A-Za-z0-9+/]+={0,2}$/,
      'a licence key as `release-cli keys licence-secret` prints it',
    )
    .optional(),
});

export type LicenceEnvironment = z.infer<typeof licenceEnvironmentSchema>;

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

/**
 * Where the public `assets` bucket is reached (plan 3.1): the CDN's origin, which serves each
 * game's pictures and trailer. Unset until the bucket exists (M0.33, M1a.40); the pages then draw
 * their placeholders.
 */
export const assetsEnvironmentSchema = z
  .object({
    APP_ENV: appEnv,
    ASSETS_ORIGIN: z
      .url({ protocol: /^https?$/ })
      .refine((value) => URL.canParse(value) && new URL(value).origin === value, {
        message: 'an origin, with no path or trailing slash',
        when: (payload) => payload.issues.length === 0,
      })
      .optional(),
  })
  .superRefine((env, context) => {
    if (env.APP_ENV !== 'staging' && env.APP_ENV !== 'production') return;
    if (env.ASSETS_ORIGIN && !env.ASSETS_ORIGIN.startsWith('https://')) {
      context.addIssue({
        code: 'custom',
        path: ['ASSETS_ORIGIN'],
        message: 'must be https on staging and production',
      });
    }
  });

export type AssetsEnvironment = z.infer<typeof assetsEnvironmentSchema>;

/**
 * The page where a creator books a call with a founder (plan 9.1, T35), such as one of a scheduling
 * service. Unset, nobody is offered a call.
 */
export const founderCallEnvironmentSchema = z.object({
  FOUNDER_CALL_URL: z.url({ protocol: /^https$/, hostname: z.regexes.domain }).optional(),
});

export type FounderCallEnvironment = z.infer<typeof founderCallEnvironmentSchema>;

/**
 * A secret that we choose and an outside service signs its messages to us with: made by the owners,
 * and the same on the api, which checks the messages, and the worker, which hands it to the
 * service. Twitch takes 10 to 100 ASCII characters and WebSub fewer than 200; fewer than 32 would
 * be guessable.
 */
const signingSecret = z
  .string()
  .regex(/^[\x21-\x7e]{32,100}$/, '32 to 100 ASCII characters without spaces')
  .optional();

/** Refuses production without the named secret. */
const neededInProduction =
  <Name extends string>(name: Name) =>
  (env: { APP_ENV: string } & Partial<Record<Name, string>>, context: z.RefinementCtx) => {
    if (env.APP_ENV === 'production' && !env[name]) {
      context.addIssue({ code: 'custom', path: [name], message: 'required in production' });
    }
  };

/**
 * The api's side of Twitch monitoring (plan 10.1): `POST /webhooks/twitch` exists only with the
 * secret Twitch signs its EventSub messages with.
 */
export const twitchWebhookEnvironmentSchema = z
  .object({ APP_ENV: appEnv, TWITCH_EVENTSUB_SECRET: signingSecret })
  .superRefine(neededInProduction('TWITCH_EVENTSUB_SECRET'));

/**
 * The worker's side: the application the sign-in uses, whose token makes the subscriptions, and
 * the secret. Production needs all of it; elsewhere, monitoring is off without any part of it.
 */
export const twitchMonitoringEnvironmentSchema = twitchEnvironmentSchema
  .extend({ TWITCH_EVENTSUB_SECRET: signingSecret })
  .superRefine(neededInProduction('TWITCH_EVENTSUB_SECRET'));

export type TwitchMonitoringEnvironment = z.infer<typeof twitchMonitoringEnvironmentSchema>;
/**
 * The api's side of YouTube monitoring (plan 10.2): `/webhooks/youtube` exists only with the secret
 * the WebSub hub signs its notices with.
 */
export const youTubeWebhookEnvironmentSchema = z
  .object({ APP_ENV: appEnv, YOUTUBE_WEBSUB_SECRET: signingSecret })
  .superRefine(neededInProduction('YOUTUBE_WEBSUB_SECRET'));

/** The worker's side: the API key that looks videos up, and the secret. As with Twitch's. */
export const youTubeMonitoringEnvironmentSchema = youTubeEnvironmentSchema
  .extend({ YOUTUBE_WEBSUB_SECRET: signingSecret })
  .superRefine(neededInProduction('YOUTUBE_WEBSUB_SECRET'));

export type YouTubeMonitoringEnvironment = z.infer<typeof youTubeMonitoringEnvironmentSchema>;

/** Where Cloudflare serves Turnstile's widget and checks its tokens. */
export const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com';

/** Cloudflare's published test keys (`1x…`, `2x…`, `3x…`): real ones start with `0x`. */
export const isTurnstileTestKey = (key: string): boolean => /^[123]x0{8}/.test(key);

/**
 * Cloudflare Turnstile (plan 3.10), the bot check on the notify-me form: the widget's site key,
 * which every visitor's browser gets, and its secret, both from the owners' Cloudflare account.
 * Required in production, which refuses the published test keys, since they let anybody through;
 * elsewhere, unset makes the form say that sign-ups are not open. `TURNSTILE_ORIGIN` points the
 * widget's script and the check at the UI checks' stand-in; never in production.
 */
export const turnstileEnvironmentSchema = z
  .object({
    APP_ENV: appEnv,
    TURNSTILE_SITE_KEY: z
      .string()
      .regex(/^[0-9]x[A-Za-z0-9_-]{10,100}$/, 'a Turnstile site key')
      .optional(),
    TURNSTILE_SECRET_KEY: z
      .string()
      .regex(/^[0-9]x[A-Za-z0-9_-]{20,200}$/, 'a Turnstile secret key')
      .optional(),
    TURNSTILE_ORIGIN: standInOrigin,
  })
  .superRefine(
    platformRules({
      id: 'TURNSTILE_SITE_KEY',
      secret: 'TURNSTILE_SECRET_KEY',
      origins: ['TURNSTILE_ORIGIN'],
    }),
  )
  .superRefine((env, context) => {
    if (env.APP_ENV !== 'production') return;
    for (const name of ['TURNSTILE_SITE_KEY', 'TURNSTILE_SECRET_KEY'] as const) {
      if (!isTurnstileTestKey(env[name] ?? '')) continue;
      context.addIssue({
        code: 'custom',
        path: [name],
        message: 'a published test key, which lets anybody through',
      });
    }
  });

export type TurnstileEnvironment = z.infer<typeof turnstileEnvironmentSchema>;

/**
 * Stripe (plan 3.1, 3.3, 6.1): the secret key, or a restricted one, of the owners' account, for the web
 * app, which opens a payment page, and the worker, which asks how a payment stands. Optional
 * everywhere: the store opens after the site does (M2.0, LG.8), and until then its pages say so.
 * Production takes a live key only, since a payment with a test key costs nothing and would give the
 * game away; everywhere else a live key is refused, since a try-out would charge somebody's card.
 * `STRIPE_API_ORIGIN` points at the stand-in for Stripe (`@sp/integrations/fixtures`); never in
 * production.
 */
export const stripeEnvironmentSchema = z
  .object({
    APP_ENV: appEnv,
    STRIPE_SECRET_KEY: z
      .string()
      .regex(/^[sr]k_(?:test|live)_[A-Za-z0-9]{16,}$/, 'a Stripe secret or restricted key')
      .optional(),
    STRIPE_API_ORIGIN: standInOrigin,
  })
  .superRefine((env, context) => {
    const refuse = (name: string, message: string) =>
      context.addIssue({ code: 'custom', path: [name], message });
    const production = env.APP_ENV === 'production';
    if (env.STRIPE_SECRET_KEY && env.STRIPE_SECRET_KEY.includes('_live_') !== production) {
      refuse(
        'STRIPE_SECRET_KEY',
        production ? 'a test key, which takes no money' : 'a live key, which charges real cards',
      );
    }
    if (production && env.STRIPE_API_ORIGIN) {
      refuse('STRIPE_API_ORIGIN', 'not allowed in production');
    }
  });

export type StripeEnvironment = z.infer<typeof stripeEnvironmentSchema>;

/** The api's side: `POST /webhooks/stripe` exists only with the secret Stripe signs its events with. */
export const stripeWebhookEnvironmentSchema = z.object({
  STRIPE_WEBHOOK_SECRET: z
    .string()
    .regex(/^whsec_[A-Za-z0-9+/=]{16,}$/, 'the signing secret of our endpoint at Stripe')
    .optional(),
});

/** The private `builds` bucket (plan 3.1, 8.4): game builds and their signed manifests. */
const buildsBucket = {
  SPACES_ENDPOINT: backupEnvironmentSchema.shape.SPACES_ENDPOINT,
  SPACES_REGION: backupEnvironmentSchema.shape.SPACES_REGION,
  BUILDS_BUCKET: backupEnvironmentSchema.shape.BACKUPS_BUCKET,
  BUILDS_ACCESS_KEY_ID: backupEnvironmentSchema.shape.BACKUPS_ACCESS_KEY_ID,
  BUILDS_SECRET_KEY: backupEnvironmentSchema.shape.BACKUPS_SECRET_KEY,
  LOCAL_STORAGE_DIR: backupEnvironmentSchema.shape.LOCAL_STORAGE_DIR,
};
const BUILDS_BUCKET_NAMES = [
  'SPACES_ENDPOINT',
  'BUILDS_BUCKET',
  'BUILDS_ACCESS_KEY_ID',
  'BUILDS_SECRET_KEY',
] as const;

/**
 * The `builds` bucket as a service reads it (plan 6.5, 8.4): with a key that can only read. Without
 * a key it is off, and no release can be checked, published or downloaded; the bucket's name and
 * address are no secrets, so they may already be set.
 */
export const buildsEnvironmentSchema = z
  .object({ APP_ENV: appEnv, ...buildsBucket })
  .superRefine((env, context) => {
    if (!env.BUILDS_ACCESS_KEY_ID && !env.BUILDS_SECRET_KEY) return;
    for (const name of BUILDS_BUCKET_NAMES) {
      if (env[name]) continue;
      context.addIssue({
        code: 'custom',
        path: [name],
        message: 'required with a key for the builds bucket',
      });
    }
  });

export type BuildsEnvironment = z.infer<typeof buildsEnvironmentSchema>;

/**
 * The private `crash-logs` bucket (plan 3.1, 8.2). The api signs uploads for it: without a key it is
 * off, and a game keeps its crash logs until there is one. The web app shows founders a log, with a
 * key of its own that can only read. The worker deletes the logs of deleted accounts.
 */
export const crashLogsEnvironmentSchema = z
  .object({
    APP_ENV: appEnv,
    SPACES_ENDPOINT: backupEnvironmentSchema.shape.SPACES_ENDPOINT,
    SPACES_REGION: backupEnvironmentSchema.shape.SPACES_REGION,
    CRASH_LOGS_BUCKET: backupEnvironmentSchema.shape.BACKUPS_BUCKET,
    CRASH_LOGS_ACCESS_KEY_ID: backupEnvironmentSchema.shape.BACKUPS_ACCESS_KEY_ID,
    CRASH_LOGS_SECRET_KEY: backupEnvironmentSchema.shape.BACKUPS_SECRET_KEY,
    LOCAL_STORAGE_DIR: backupEnvironmentSchema.shape.LOCAL_STORAGE_DIR,
  })
  .superRefine((env, context) => {
    if (!env.CRASH_LOGS_ACCESS_KEY_ID && !env.CRASH_LOGS_SECRET_KEY) return;
    for (const name of [
      'SPACES_ENDPOINT',
      'CRASH_LOGS_BUCKET',
      'CRASH_LOGS_ACCESS_KEY_ID',
      'CRASH_LOGS_SECRET_KEY',
    ] as const) {
      if (env[name]) continue;
      context.addIssue({
        code: 'custom',
        path: [name],
        message: 'required with a key for the crash logs bucket',
      });
    }
  });

export type CrashLogsEnvironment = z.infer<typeof crashLogsEnvironmentSchema>;

const isThisComputer = (origin: string): boolean =>
  URL.canParse(origin) && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname);

/**
 * What `release-cli publish` and `rollback` read on the machine that uploads a build (plan 8.4): the
 * site whose console registers the release, and the `builds` bucket with a key that may write to
 * it. That key is on this machine only. The services have one that can read and nothing more, so
 * nobody who gets into a server can replace a build.
 */
export const releaseToolEnvironmentSchema = z
  .object({
    PUBLIC_ORIGIN: z
      .url({ protocol: /^https?$/ })
      .refine((value) => URL.canParse(value) && new URL(value).origin === value, {
        message: 'an origin, with no path or trailing slash',
        when: (payload) => payload.issues.length === 0,
      }),
    ...buildsBucket,
  })
  .superRefine((env, context) => {
    const refuse = (name: string, message: string) =>
      context.addIssue({ code: 'custom', path: [name], message });
    const local = isThisComputer(env.PUBLIC_ORIGIN);
    if (!local && !env.PUBLIC_ORIGIN.startsWith('https://')) {
      refuse('PUBLIC_ORIGIN', 'must be https, or the release token could be read on the way');
    }
    if (env.LOCAL_STORAGE_DIR) {
      if (!local) refuse('LOCAL_STORAGE_DIR', 'only for a site that runs on this computer');
      if (env.BUILDS_BUCKET) refuse('BUILDS_BUCKET', 'not together with LOCAL_STORAGE_DIR');
      return;
    }
    for (const name of BUILDS_BUCKET_NAMES) if (!env[name]) refuse(name, 'required');
  });

export type ReleaseToolEnvironment = z.infer<typeof releaseToolEnvironmentSchema>;
