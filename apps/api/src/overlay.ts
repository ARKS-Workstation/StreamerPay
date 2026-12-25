import { TypeBoxValidatorCompiler } from '@fastify/type-provider-typebox';
import { OVERLAY_TICKET_MINUTES } from '@sp/config';
import { overlayOfTicket, overlayOfToken, type OverlayPass } from '@sp/db';
import { overlayTicket, readOverlayTicket, type Keyring } from '@sp/domain';
import { TicketAnswer, TicketRequest, type OverlayPage } from '@sp/overlay';
import type postgres from 'postgres';

import { ApiError } from './errors';
import { rateLimited } from './rate-limit';
import type { ApiServer } from './server';

export interface OverlayDeps {
  sql: postgres.Sql;
  /** The keys that tickets are sealed with. */
  sealing: Keyring;
  page: OverlayPage;
  clock?: () => Date;
}

/** Headers of everything under `/o`: nobody's search result, and no address given away. */
const HEADERS = {
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex, nofollow',
  'x-content-type-options': 'nosniff',
  'strict-transport-security': 'max-age=63072000; includeSubDomains; preload',
} as const;

/** The scope for `/o`. */
export function overlayScope(register: (scope: ApiServer) => void) {
  return async (scope: ApiServer) => {
    // Takes a request as it is or not at all: nothing in it is changed to fit, or dropped.
    scope.setValidatorCompiler(TypeBoxValidatorCompiler);
    scope.addHook('onRequest', async (_request, reply) => {
      reply.headers(HEADERS);
    });
    register(scope);
  };
}

/** The overlay's address was changed, or it never was one. */
const closed = () => new ApiError(401, 'overlay_closed', 'This overlay address does not work.');

/**
 * The stream overlay (plan 9.7, T39). `GET /o` is the page that OBS shows, the same for everybody:
 * whose it is stands behind the `#` of its address, which no browser sends. `POST /o/ticket` takes
 * that token once, in a body, and gives a ticket for it and where the streamer wants things. A
 * ticket is good for a while and for a new one later, but only while the token it came from is.
 */
export function overlayRoutes({ sql, sealing, page, clock = () => new Date() }: OverlayDeps) {
  /** Whom a request's token or ticket stands for. */
  const passOf = async ({ token, ticket }: TicketRequest, now: Date): Promise<OverlayPass> => {
    if (token !== undefined) return (await overlayOfToken(sql, token)) ?? refuse();
    const read = readOverlayTicket(sealing, ticket ?? '', now);
    return (read?.renews ? await overlayOfTicket(sql, read) : null) ?? refuse();
  };
  const refuse = (): never => {
    throw closed();
  };
  return (scope: ApiServer) => {
    scope.get('/', async (_request, reply) =>
      reply
        .headers({
          'content-security-policy': page.policy,
          'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
          'x-frame-options': 'DENY',
          // The same document for all, and none of it is anybody's.
          'cache-control': 'public, max-age=300',
        })
        .type('text/html; charset=utf-8')
        .send(page.html),
    );

    scope.post(
      '/ticket',
      {
        // What it shows in the body is all that it has: no cookie is read here, so there is none
        // that another site could make use of.
        config: { csrf: false },
        bodyLimit: 1024,
        preHandler: rateLimited('overlay.ticket'),
        schema: { body: TicketRequest, response: { 200: TicketAnswer } },
      },
      async (request, reply) => {
        const now = clock();
        const { layout, ...of } = await passOf(request.body, now);
        const { alertAt, counterAt, calm, version } = layout;
        reply.header('cache-control', 'no-store');
        return {
          ticket: overlayTicket(sealing, of, now),
          renew_after: (OVERLAY_TICKET_MINUTES * 60) / 2,
          layout: { alert: alertAt, counter: counterAt, calm, version },
        };
      },
    );
  };
}
