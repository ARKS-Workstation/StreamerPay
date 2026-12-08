import type { ServiceEnvironment } from '@sp/config';
import { clientIp } from '@sp/domain';

import { webEnvironment } from './env';

/**
 * The client's IP for this request, from the trusted proxy header only (plan 3.6), or null.
 * Callers hash it at once (`hashIp` in @sp/domain); the raw address is never stored.
 */
export function requestClientIp(
  headers: Headers,
  env: Pick<ServiceEnvironment, 'TRUSTED_PROXY_HEADER'> = webEnvironment(),
): string | null {
  return clientIp((name) => headers.get(name), env.TRUSTED_PROXY_HEADER);
}
