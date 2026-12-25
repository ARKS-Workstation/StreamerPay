import { pino, type DestinationStream, type Logger, type LoggerOptions } from 'pino';

import { KEY_ENV } from './keys';
import { OPAQUE_TOKEN_PATTERN } from './opaque-tokens';
import { OVERLAY_SECRET_PATTERN } from './overlay-tokens';

export type { DestinationStream, Logger, LoggerOptions };

/** Environment variables that hold secrets; they are never written to a log (plan 3.6). */
export const SECRET_ENV_NAMES: readonly string[] = [
  ...Object.values(KEY_ENV),
  'DATABASE_URL',
  'LICENCE_SIGNING_KEY',
  'SESSION_SECRET',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'RESEND_API_KEY',
  'RESEND_WEBHOOK_SECRET',
  'ANTHROPIC_API_KEY',
  'TWITCH_CLIENT_SECRET',
  'TWITCH_EVENTSUB_SECRET',
  'GOOGLE_CLIENT_SECRET',
  'YOUTUBE_WEBSUB_SECRET',
  'YOUTUBE_API_KEY',
  'SPACES_SECRET_KEY',
  'BACKUPS_SECRET_KEY',
  'BUILDS_SECRET_KEY',
  'CRASH_LOGS_SECRET_KEY',
  'BACKUP_DATABASE_URL',
  'TURNSTILE_SECRET_KEY',
];

const HEADER_SECRETS = [
  'authorization',
  'Authorization',
  'cookie',
  'Cookie',
  '"set-cookie"',
  '"Set-Cookie"',
  '"x-api-key"',
  '"X-Api-Key"',
];

/**
 * Paths pino removes from every log line, wherever the usual shapes put them: secret variables at
 * the top level, under one object or under `env`; credential fields; and secret headers on any
 * request or response. `secretScrubber` catches what sits deeper.
 */
export const LOG_REDACT_PATHS: readonly string[] = [
  ...SECRET_ENV_NAMES.flatMap((name) => [name, `*.${name}`, `env.${name}`, `*.env.${name}`]),
  ...['key', 'keys', 'secret', 'password', 'token', 'apiKey'].flatMap((name) => [
    name,
    `*.${name}`,
  ]),
  ...HEADER_SECRETS.flatMap((name) => {
    const path = name.startsWith('"') ? `[${name}]` : `.${name}`;
    return [`headers${path}`, `*.headers${path}`];
  }),
];

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Removes secrets by value from a serialized log line, whatever path they reached it by (nested,
 * in an array, on an error): keyring entries (`<version>:<base64>`), credentials in URLs, values of
 * fields named like secrets, and the literal values of the secret variables set in this process.
 */
export function secretScrubber(
  env: Readonly<Record<string, string | undefined>> = process.env,
): (line: string) => string {
  const literals = SECRET_ENV_NAMES.flatMap((name) => {
    const value = env[name];
    if (!value || value.length < 8) return [];
    // A keyring list also appears entry by entry.
    const parts = value
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length >= 8);
    return [value, ...parts];
  })
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp);
  const literal = literals.length > 0 ? new RegExp(literals.join('|'), 'g') : undefined;
  return (line) => {
    let out = line
      .replace(/\b\d{1,5}:[A-Za-z0-9+/_-]{40,}={0,2}/g, '[redacted]')
      // Unsubscribe and lead tokens in links (`?t=<version>.<sealed claims>`).
      .replace(/([?&]t=)\d{1,4}\.[A-Za-z0-9_-]{40,}/g, '$1[redacted]')
      // The device codes and refresh tokens that games hold (plan 8.2, 8.3), and any signed token:
      // a licence token is one.
      .replace(OPAQUE_TOKEN_PATTERN, '[redacted]')
      // The secret in an overlay's address, and the tickets its page gets for it (plan 9.7).
      .replace(OVERLAY_SECRET_PATTERN, '[redacted]')
      .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, '[redacted]')
      // The tokens in links: unsubscribe's and a lead's (`?t=<version>.<sealed claims>`), and the
      // notify-me confirmation's (`?t=<secret>`).
      .replace(/([?&]t=)(?:\d{1,4}\.)?[A-Za-z0-9_-]{40,}/g, '$1[redacted]')
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@"]+@/gi, '$1[redacted]@')
      .replace(
        /"((?:[A-Za-z0-9_]*(?:_KEY|_KEYS|SECRET|Secret|secret|PASSWORD|Password|password|TOKEN|Token|token))|key|keys)":"(?:[^"\\]|\\.)*"/g,
        '"$1":"[redacted]"',
      );
    if (literal) out = out.replace(literal, '[redacted]');
    return out;
  };
}

/** A pino logger with the shared redaction. Apps pass their own options (level, name). */
export function createLogger(options: LoggerOptions = {}, destination?: DestinationStream): Logger {
  const scrub = secretScrubber();
  const config: LoggerOptions = {
    ...options,
    redact: { paths: [...LOG_REDACT_PATHS], censor: '[redacted]' },
    hooks: { ...options.hooks, streamWrite: (line) => scrub(line) },
  };
  return destination ? pino(config, destination) : pino(config);
}
