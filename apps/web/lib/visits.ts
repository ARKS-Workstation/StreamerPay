import { DEVICE_COOKIE_SECONDS, DEVICE_ID_ON_VISITS, VISIT_WINDOW_SECONDS } from '@sp/config';
import { recordVisit, type RateLimiter, type VisitOptions } from '@sp/db';
import {
  browserFamily,
  deviceHash,
  hashIp,
  isOwnStep,
  isPrefetch,
  isProgram,
  isReload,
  loadKeyrings,
  newDeviceId,
  readDeviceCookie,
  serializeDeviceCookie,
  type Keyring,
  type Logger,
} from '@sp/domain';
import type postgres from 'postgres';

import { requestClientIp } from './client-ip';
import type { FollowedLink } from './creator-code';
import { webRateLimiter, webSql } from './db';
import { requestLogger } from './log';

export interface VisitDeps {
  sql: () => postgres.Sql;
  limiter: () => RateLimiter;
  /** The IP-hash key (plan 10.6). */
  ipHash: () => Keyring;
}

export interface VisitLogOptions {
  now?: Date;
  /** Whether visits give browsers a device ID and keep its hash. */
  deviceId?: boolean;
  deps?: VisitDeps;
  logger?: Logger;
}

let ipHashKey: Keyring | undefined;

/** The IP-hash key, loaded once. */
export const webIpHash = (): Keyring => (ipHashKey ??= loadKeyrings().ipHash);

const webDeps: VisitDeps = { sql: webSql, limiter: webRateLimiter, ipHash: webIpHash };

export interface LoggedVisit {
  /** Gives a browser that has no device ID one, where the visit keeps it. */
  setCookie: string | null;
  /** Settles when the log is done with it, and never rejects. The page does not wait for it. */
  done: Promise<void>;
}

/**
 * Logs one opening of a streamer's link (plan 9.3, 10.6), the only place that does, whether the
 * link leads to a game's page or to `/c/<handle>`. Null when no person opened it (a page fetched
 * ahead of time, a link preview, a search engine), and for a step from one of our own pages: from
 * a streamer's page to a game's it is one visit, which the first page logged. It keeps the code,
 * tag, game and minute, a keyed hash of the address, the browser's family and, with `deviceId`, a
 * hash of its device ID, and nothing else. Over the rate limit, or when the log cannot be written,
 * the visit is lost and the page is not.
 *
 * A browser is told from the others by its device ID. One that sends none is new, however many
 * viewers of a stream share its address, unless it says it is reloading: then it kept no cookie.
 * While visits keep no device ID, the address and family are all there is to tell it by.
 */
export function logVisit(
  request: Pick<Request, 'headers'>,
  link: FollowedLink,
  {
    now = new Date(),
    deviceId = DEVICE_ID_ON_VISITS,
    deps = webDeps,
    logger,
  }: VisitLogOptions = {},
): LoggedVisit | null {
  const { headers } = request;
  const userAgent = headers.get('user-agent');
  if (isPrefetch(headers) || isProgram(userAgent) || isOwnStep(headers)) return null;
  const known = deviceId ? readDeviceCookie(headers.get('cookie')) : null;
  const device = deviceId ? (known ?? newDeviceId()) : null;
  const reload = isReload(headers);

  const log = async (): Promise<void> => {
    const ip = requestClientIp(headers);
    if (!(await deps.limiter().check('visit.log', { ip }, now)).allowed) return;
    let knownBy: VisitOptions['knownBy'] = null;
    if (known) knownBy = 'device';
    else if (ip !== null && (reload || !deviceId)) knownBy = 'address';
    await recordVisit(
      deps.sql(),
      {
        codeId: link.code.id,
        tag: link.tag,
        gameSlug: link.gameSlug,
        at: now,
        ip: ip === null ? null : hashIp(deps.ipHash(), ip),
        deviceHash: device && deviceHash(device),
        browserFamily: browserFamily(userAgent),
      },
      { knownBy, reload, windowSeconds: VISIT_WINDOW_SECONDS },
    );
  };
  return {
    setCookie: device && !known ? serializeDeviceCookie(device, DEVICE_COOKIE_SECONDS) : null,
    done: log().catch((error: unknown) => {
      requestLogger(headers, logger).error(
        { event: 'visit.log_failed', err: error },
        'visit not logged',
      );
    }),
  };
}
