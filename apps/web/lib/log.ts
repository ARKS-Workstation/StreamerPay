import { createLogger, REQUEST_ID_HEADER, type DestinationStream, type Logger } from '@sp/domain';

let root: Logger | undefined;

/** The web app's logger, with the shared redaction (plan 3.6). */
export function webLogger(
  level = process.env.LOG_LEVEL ?? 'info',
  destination?: DestinationStream,
): Logger {
  if (destination) return createLogger({ level, base: { service: 'web' } }, destination);
  root ??= createLogger({ level, base: { service: 'web' } });
  return root;
}

/** A logger for one request: every line carries the request ID the proxy set (plan 3.8). */
export function requestLogger(headers: Pick<Headers, 'get'>, logger: Logger = webLogger()): Logger {
  return logger.child({ requestId: headers.get(REQUEST_ID_HEADER) ?? undefined });
}
