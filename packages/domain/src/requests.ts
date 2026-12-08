import { isIP } from 'node:net';

import { uuidv7 } from './ids';
import { canonicalIp } from './keys';

/** The header that carries a request's ID from the edge into logs and queued jobs (plan 3.8). */
export const REQUEST_ID_HEADER = 'x-request-id';

const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{8,128}$/;

/**
 * The request ID to use: the incoming one when it is a plausible ID, otherwise a new UUIDv7. An
 * incoming value is never trusted beyond its shape, so it cannot inject into log lines.
 */
export function acceptRequestId(incoming: string | null | undefined): string {
  return incoming && SAFE_REQUEST_ID.test(incoming) ? incoming : uuidv7();
}

/**
 * The client's IP address, read only from the configured trusted proxy header (plan 3.6). With no
 * header configured, or no valid address in it, there is no client IP: never a guess from another
 * header, which a client could forge, and never the proxy's own address. A list takes its last
 * entry, the one the trusted proxy appended.
 */
export function clientIp(
  header: (name: string) => string | null | undefined,
  trustedHeader: string | undefined,
): string | null {
  if (!trustedHeader) return null;
  const value = header(trustedHeader);
  if (!value) return null;
  const last = value.split(',').at(-1)?.trim() ?? '';
  const bare = last.replace(/%.*$/, '');
  return isIP(bare) === 0 ? null : canonicalIp(bare);
}
