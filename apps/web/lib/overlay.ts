import {
  overlayAddressToken,
  overlayState,
  renewOverlayAddress,
  resetOverlayCount,
  saveOverlaySettings,
  sendTestAlert,
  type RateLimiter,
  type SessionStore,
  type SwitchReader,
} from '@sp/db';
import {
  OVERLAY_COUNTERS,
  OVERLAY_PLACES,
  overlayUrl,
  type Keyring,
  type Logger,
} from '@sp/domain';
import type postgres from 'postgres';
import { z } from 'zod';

import { currentCreator, hasDashboard, type DashboardCreator } from './creator';
import { webRateLimiter, webSessionStore, webSql, webSwitches } from './db';
import { webPublicOrigin } from './env';
import { errorResponse, readJsonBody } from './http';
import { requestLogger } from './log';
import { webSealing } from './sealing';
import { tooManyTries } from './too-many';

/**
 * A creator's stream overlay, as their dashboard handles it (plan 9.7; design 7.2, 8.1). Its address
 * is a secret, so no page has it in its source: the browser asks for it when they press "Copy" or
 * "Reveal", and neither the answer nor a line of the log keeps it.
 */
export interface OverlayDeps {
  sql: postgres.Sql;
  sessions: SessionStore;
  limiter: RateLimiter;
  switches: Pick<SwitchReader, 'isPaused'>;
  /** The keys that the addresses come from. */
  sealing: Keyring;
  /** PUBLIC_ORIGIN, where the overlay is. */
  origin: string;
  clock?: () => Date;
  logger?: Logger;
}

const webDeps = (): OverlayDeps => ({
  sql: webSql(),
  sessions: webSessionStore(),
  limiter: webRateLimiter(),
  switches: webSwitches(),
  sealing: webSealing(),
  origin: webPublicOrigin(),
});

/** What the address route answers. */
export interface OverlayUrl {
  url: string;
}

/** Why nobody's overlay shows an alert now, while a founder has the switch off (plan 14.2). */
export const ALERTS_PAUSED =
  'Alerts are paused for everyone right now. They come back by themselves.';
/** Why theirs shows nothing at all while their account is suspended (docs/db.md "The overlay"). */
export const OVERLAY_EMPTY = 'Your overlay is empty while your account is suspended.';

const change = z
  .strictObject({
    alertAt: z.enum(OVERLAY_PLACES),
    counterAt: z.enum(OVERLAY_PLACES),
    counter: z.enum([...OVERLAY_COUNTERS, 'off']),
    calm: z.boolean(),
  })
  .partial()
  .refine((wanted) => Object.keys(wanted).length > 0);

/** What the save route takes: one thing or several. */
export type OverlaySave = z.input<typeof change>;

const done = () => new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });

export function overlayRoutes(getDeps: () => OverlayDeps = webDeps) {
  /** Runs `act` for the signed-in creator. */
  const forCreator =
    (act: (creator: DashboardCreator, deps: OverlayDeps, request: Request) => Promise<Response>) =>
    async (request: Request): Promise<Response> => {
      const deps = getDeps();
      const creator = await currentCreator(request.headers, deps);
      if (!creator || !hasDashboard(creator)) {
        return errorResponse(request, 401, 'signed_out', 'You’re signed out. Sign in again.');
      }
      return act(creator, deps, request);
    };

  return {
    /** POST: the address for OBS. The first time somebody asks, it is made. */
    address: forCreator(async ({ creatorId }, deps, request) => {
      const { sql, sealing, origin, clock = () => new Date() } = deps;
      const token = await overlayAddressToken(sql, { creatorId, sealing, now: clock() });
      if (token === null) {
        return errorResponse(
          request,
          409,
          'address_gone',
          'We can’t show this address any more. Your overlay still works. For another one, press “Regenerate URL”.',
        );
      }
      const answer: OverlayUrl = { url: overlayUrl(origin, token) };
      return Response.json(answer, { headers: { 'Cache-Control': 'no-store' } });
    }),

    /** POST: a new address. The one before it stops working at once (Creator Terms 21.3). */
    renew: forCreator(async ({ creatorId }, deps, request) => {
      const { sql, sealing, clock = () => new Date(), logger } = deps;
      await renewOverlayAddress(sql, { creatorId, sealing, now: clock() });
      requestLogger(request.headers, logger).info(
        { event: 'overlay.address_renewed', creatorId },
        'overlay address renewed',
      );
      return done();
    }),

    /** POST: changes what it names. An overlay that is open follows within seconds. */
    save: forCreator(async ({ creatorId }, { sql, clock = () => new Date() }, request) => {
      const body = await readJsonBody(request, 1024);
      if (!body.ok) return body.response;
      const wanted = change.safeParse(body.value);
      if (!wanted.success) {
        return errorResponse(request, 400, 'invalid_request', 'The request is malformed.');
      }
      if (await saveOverlaySettings(sql, creatorId, wanted.data, clock())) return done();
      return errorResponse(
        request,
        409,
        'same_place',
        'The alert and the counter can’t stand in the same place.',
      );
    }),

    /** POST: "This stream" counts from 0 again. */
    reset: forCreator(async ({ creatorId }, { sql, clock = () => new Date() }) => {
      await resetOverlayCount(sql, creatorId, clock());
      return done();
    }),

    /** POST: an alert marked TEST on their overlay, which counts nowhere. */
    test: forCreator(async ({ creatorId }, deps, request) => {
      const { sql, limiter, switches, clock = () => new Date() } = deps;
      const now = clock();
      const limit = await limiter.check('overlay.test', { ip: null, account: creatorId }, now);
      if (!limit.allowed) {
        return errorResponse(request, 429, 'rate_limited', tooManyTries(limit.retryAfterSeconds));
      }
      // Nobody sees it, and what comes in meanwhile is not shown afterwards either.
      if ((await overlayState(sql, creatorId, now)).code === null) {
        return errorResponse(request, 409, 'overlay_empty', OVERLAY_EMPTY);
      }
      if (await switches.isPaused('overlay_alerts')) {
        return errorResponse(request, 409, 'alerts_paused', ALERTS_PAUSED);
      }
      await sendTestAlert(sql, creatorId, now);
      return done();
    }),
  };
}
