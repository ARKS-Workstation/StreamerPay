import { overlayAddressToken, renewOverlayAddress, type SessionStore } from '@sp/db';
import { overlayUrl, type Keyring, type Logger } from '@sp/domain';
import type postgres from 'postgres';

import { currentCreator, hasDashboard, type DashboardCreator } from './creator';
import { webSessionStore, webSql } from './db';
import { webPublicOrigin } from './env';
import { errorResponse } from './http';
import { requestLogger } from './log';
import { webSealing } from './sealing';

/**
 * A creator's stream overlay, as their dashboard handles it (plan 9.7; design 7.2, 8.1). Its address
 * is a secret, so no page has it in its source: the browser asks for it when they press "Copy" or
 * "Reveal", and neither the answer nor a line of the log keeps it.
 */
export interface OverlayDeps {
  sql: postgres.Sql;
  sessions: SessionStore;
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
  sealing: webSealing(),
  origin: webPublicOrigin(),
});

/** What the address route answers. */
export interface OverlayUrl {
  url: string;
}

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
      return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
    }),
  };
}
