import { DEVICE_COOKIE_SECONDS } from '@sp/config';
import { recordSighting, type SessionStore } from '@sp/db';
import {
  deviceHash,
  hashIp,
  isPrefetch,
  newDeviceId,
  readDeviceCookie,
  readSessionCookie,
  serializeDeviceCookie,
  type Keyring,
  type Logger,
} from '@sp/domain';
import type { NextRequest } from 'next/server';
import type postgres from 'postgres';

import { requestClientIp } from './client-ip';
import { currentCreator, hasDashboard } from './creator';
import { webSessionStore, webSql } from './db';
import { DASHBOARD_PATH } from './join';
import { requestLogger } from './log';
import { webIpHash, type LoggedVisit } from './visits';

export interface SightingDeps {
  sql: () => postgres.Sql;
  sessions: () => SessionStore;
  /** The IP-hash key (plan 10.6). */
  ipHash: () => Keyring;
}

const webDeps: SightingDeps = { sql: webSql, sessions: webSessionStore, ipHash: webIpHash };

const isDashboard = (path: string): boolean =>
  path === DASHBOARD_PATH || path.startsWith(`${DASHBOARD_PATH}/`);

/**
 * Notes that a creator opened their dashboard (plan 13): a hash of this browser's device ID and a
 * keyed hash of its address, which the self-purchase and referral checks compare buyers with. A
 * browser without a device ID gets one here, for 90 days that nothing extends, and only once a
 * creator with a dashboard is signed in on it: the Cookie and Device Notice says we never set it
 * for someone who only looks around. Null for everybody else. When it cannot be written, the note
 * is lost and the page is not.
 */
export async function noteSighting(
  request: Pick<NextRequest, 'headers' | 'method' | 'nextUrl'>,
  {
    now = new Date(),
    deps = webDeps,
    logger,
  }: { now?: Date; deps?: SightingDeps; logger?: Logger } = {},
): Promise<LoggedVisit | null> {
  const { headers } = request;
  const cookies = headers.get('cookie');
  if (request.method !== 'GET' || !isDashboard(request.nextUrl.pathname)) return null;
  // The pictures on a page come from the same place, and are no visit of their own.
  if (headers.get('sec-fetch-dest') === 'image') return null;
  if (isPrefetch(headers) || !readSessionCookie(cookies)) return null;
  const lost = (error: unknown): null => {
    requestLogger(headers, logger).error(
      { event: 'sighting.note_failed', err: error },
      'dashboard visit not noted',
    );
    return null;
  };
  try {
    const creator = await currentCreator(headers, { sql: deps.sql(), sessions: deps.sessions() });
    if (!creator || !hasDashboard(creator)) return null;
    const known = readDeviceCookie(cookies);
    const device = known ?? newDeviceId();
    const ip = requestClientIp(headers);
    const written = recordSighting(deps.sql(), {
      userId: creator.userId,
      at: now,
      ip: ip === null ? null : hashIp(deps.ipHash(), ip),
      deviceHash: deviceHash(device),
    });
    return {
      setCookie: known ? null : serializeDeviceCookie(device, DEVICE_COOKIE_SECONDS),
      done: written.then(() => undefined, lost).then(() => undefined),
    };
  } catch (error) {
    return lost(error);
  }
}
