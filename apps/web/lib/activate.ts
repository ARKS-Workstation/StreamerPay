import {
  approveActivation,
  denyActivation,
  findActivation,
  removeDevice,
  type ActiveDevice,
  type RateLimiter,
  type SessionStore,
  type WaitingActivation,
} from '@sp/db';
import type { Logger } from '@sp/domain';
import type postgres from 'postgres';

import { requestClientIp } from './client-ip';
import { currentCreator } from './creator';
import { nextStep } from './creator-terms';
import { webRateLimiter, webSessionStore, webSql } from './db';
import { webEnvironment } from './env';
import { errorResponse, readJsonBody } from './http';
import { DASHBOARD_PATH } from './join';
import { requestLogger } from './log';
import { currentSession } from './session';

/**
 * What `/activate` asks for (plan 8.2, 3.10, design 7.2): a signed-in person types the code from
 * their game's screen, sees what is asking, and approves it or turns it down. The rules are in
 * `@sp/db`; here they become answers that the page has words for.
 */

/** What is asking, as the page shows it. */
export interface ActivationView {
  id: string;
  game: string;
  platform: string;
  device: string;
}

/** A device that holds a place, as the page shows it. */
export interface DeviceView {
  id: string;
  name: string;
  platform: string;
  /** When it was last online, as a time: the page writes the day the reader's way. */
  lastSeen: string;
}

export type ActivateAnswer =
  | { status: 'waiting'; activation: ActivationView }
  | { status: 'approved' }
  | { status: 'denied' }
  | { status: 'expired' }
  | { status: 'not_found' }
  /**
   * Nothing on this account to play it with. `finish` leads on in a sign-up that is not done, and
   * `limited` is a streamer whose tier comes without free copies.
   */
  | { status: 'no_copy'; finish: string | null; limited: boolean }
  | { status: 'on_hold' }
  | { status: 'device_limit'; limit: number; devices: DeviceView[] }
  | { status: 'removed' }
  | { status: 'rate_limited'; retryAfterSeconds: number };

export interface ActivateDeps {
  sql: postgres.Sql;
  sessions: SessionStore;
  limiter: RateLimiter;
  clientIp: (request: Request) => string | null;
  clock?: () => Date;
  logger?: Logger;
}

const webDeps = (): ActivateDeps => ({
  sql: webSql(),
  sessions: webSessionStore(),
  limiter: webRateLimiter(),
  clientIp: (request) => requestClientIp(request.headers, webEnvironment()),
});

const PLATFORM = { windows: 'Windows', macos: 'macOS' } as const;

const activationView = ({ id, game, platform, deviceName }: WaitingActivation): ActivationView => ({
  id,
  game: game.title,
  platform: PLATFORM[platform],
  device: deviceName,
});

const deviceView = ({ id, name, platform, lastSeenAt }: ActiveDevice): DeviceView => ({
  id,
  name,
  platform: PLATFORM[platform],
  lastSeen: lastSeenAt.toISOString(),
});

/** Whether a streamer never had free copies because of their tier (`CREATOR_COPIES_FOR`). */
async function waitsForTier(
  sql: postgres.Sql,
  { creatorId, userId }: { creatorId: string; userId: string },
): Promise<boolean> {
  const [row] = await sql<{ waits: boolean }[]>`
    SELECT tier = 'limited' AND NOT EXISTS (
      SELECT FROM entitlements WHERE user_id = ${userId} AND kind = 'creator') AS waits
    FROM creators WHERE id = ${creatorId}
  `;
  return row?.waits ?? false;
}

export function activateRoutes(getDeps: () => ActivateDeps = webDeps) {
  /**
   * Answers a signed-in person about the one text their request sends as `field`. The log says what
   * came of it, and neither the code nor the device's name.
   */
  const answer = async (
    request: Request,
    event: string,
    field: string,
    act: (value: string, userId: string, deps: ActivateDeps, now: Date) => Promise<ActivateAnswer>,
  ): Promise<Response> => {
    const deps = getDeps();
    const session = await currentSession(request.headers, deps.sessions);
    if (!session) {
      return errorResponse(request, 401, 'signed_out', 'Your sign-in has ended. Sign in again.');
    }
    const body = await readJsonBody(request, 1024);
    if (!body.ok) return body.response;
    const value = (body.value as Record<string, unknown> | null)?.[field];
    const now = (deps.clock ?? (() => new Date()))();
    const result = await act(typeof value === 'string' ? value : '', session.userId, deps, now);
    requestLogger(request.headers, deps.logger).info(
      { event, outcome: result.status },
      'activation page',
    );
    return Response.json(result, {
      status: result.status === 'rate_limited' ? 429 : 200,
      headers: {
        'Cache-Control': 'no-store',
        ...(result.status === 'rate_limited'
          ? { 'Retry-After': String(result.retryAfterSeconds) }
          : {}),
      },
    });
  };

  return {
    /** POST `{ code }`: what is asking with this code. */
    find: (request: Request) =>
      answer(request, 'activate.find', 'code', async (typed, userId, deps, now) => {
        const ip = deps.clientIp(request);
        const found = await findActivation(deps.sql, deps.limiter, { typed, userId, ip }, now);
        return found.status === 'found'
          ? { status: 'waiting', activation: activationView(found.activation) }
          : found;
      }),

    /** POST `{ activation }`: "Approve this device", for what `find` showed. */
    approve: (request: Request) =>
      answer(request, 'activate.approve', 'activation', async (activationId, userId, deps, now) => {
        const result = await approveActivation(deps.sql, { activationId, userId }, now);
        switch (result.status) {
          case 'no_licence': {
            const creator = await currentCreator(request.headers, deps);
            const step = creator ? nextStep(creator) : DASHBOARD_PATH;
            const finish = step === DASHBOARD_PATH ? null : step;
            const limited = creator !== null && !finish && (await waitsForTier(deps.sql, creator));
            return { status: 'no_copy', finish, limited };
          }
          case 'licence_suspended':
            return { status: 'on_hold' };
          case 'device_limit':
            return { ...result, devices: result.devices.map(deviceView) };
          default:
            return result;
        }
      }),

    /** POST `{ activation }`: "That's not me". */
    deny: (request: Request) =>
      answer(request, 'activate.deny', 'activation', (activationId, userId, deps, now) =>
        denyActivation(deps.sql, { activationId, userId }, now),
      ),

    /** POST `{ device }`: removes one of the person's own devices, to make room. */
    remove: (request: Request) =>
      answer(request, 'activate.remove', 'device', async (deviceId, userId, deps, now) => {
        await removeDevice(deps.sql, { deviceId, userId }, now);
        return { status: 'removed' };
      }),
  };
}
