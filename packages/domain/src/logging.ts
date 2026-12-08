import { pino, type DestinationStream, type Logger, type LoggerOptions } from 'pino';

export type { DestinationStream, Logger, LoggerOptions };

import { KEY_ENV } from './keys';

/**
 * Paths pino removes from every log line: key material, credentials and session secrets. A
 * keyring also prints itself without its keys, so a keyring logged under any other name is safe.
 */
export const LOG_REDACT_PATHS: readonly string[] = [
  ...Object.values(KEY_ENV).flatMap((name) => [name, `*.${name}`, `env.${name}`]),
  'LICENCE_SIGNING_KEY',
  '*.LICENCE_SIGNING_KEY',
  'key',
  '*.key',
  'keys',
  '*.keys',
  'secret',
  '*.secret',
  'password',
  '*.password',
  'token',
  '*.token',
  'apiKey',
  '*.apiKey',
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  'headers.authorization',
  'headers.cookie',
];

/** A pino logger with the shared redaction. Apps pass their own options (level, name). */
export function createLogger(options: LoggerOptions = {}, destination?: DestinationStream): Logger {
  const config: LoggerOptions = {
    ...options,
    redact: { paths: [...LOG_REDACT_PATHS], censor: '[redacted]' },
  };
  return destination ? pino(config, destination) : pino(config);
}
