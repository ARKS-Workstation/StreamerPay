import { createHash } from 'node:crypto';

import { TypeBoxValidatorCompiler } from '@fastify/type-provider-typebox';
import { OVERLAY_ANSWER_SECONDS, OVERLAY_TICKET_MINUTES } from '@sp/config';
import {
  overlayOfTicket,
  overlayOfToken,
  overlayStates,
  type OverlayPass,
  type OverlayState,
} from '@sp/db';
import { overlayTicket, readOverlayTicket, type Keyring } from '@sp/domain';
import {
  EventsAnswer,
  EventsQuery,
  TicketAnswer,
  TicketRequest,
  type Alert,
  type OverlayPage,
} from '@sp/overlay';
import type { FastifyReply } from 'fastify';
import type postgres from 'postgres';

import { ApiError } from './errors';
import { gather } from './gather';
import { keepAnswers } from './kept';
import { rateLimited } from './rate-limit';
import type { ApiServer } from './server';

export interface OverlayDeps {
  sql: postgres.Sql;
  /** The keys that tickets are sealed with. */
  sealing: Keyring;
  page: OverlayPage;
  clock?: () => Date;
  /** Counts the milliseconds an answer is kept for; `performance.now` unless a test sets it. */
  elapsed?: () => number;
}

/** How many streamers' answers are kept at once: far more than will ever be live together. */
const STREAMERS_KEPT = 20_000;

/**
 * Overlays never have more than two of the api's five database connections, however many ask in one
 * instant, and one look is for up to 200 streamers.
 */
const LOOKS = { atOnce: 2, most: 200 };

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

const cursorOf = (number: number): string => `c${number}`;

/**
 * Where to go on from. A cursor that has not come yet is none of this streamer's, or from before the
 * database was restored: then it is from now on.
 */
const after = (since: string | undefined, last: number): number => {
  const read = since === undefined ? last : Number(since.slice(1));
  return read > last ? last : read;
};

/** Events of the same kind for the same game as one alert, in the order of the first of each. */
function alertsOf(events: OverlayState['events'], from: number): Alert[] {
  const alerts = new Map<string, Alert>();
  for (const { number, kind, game, isTest } of events) {
    if (number <= from) continue;
    const same = `${kind} ${isTest} ${game}`;
    const alert = alerts.get(same) ?? { kind, game, count: 0, test: isTest };
    alerts.set(same, { ...alert, count: alert.count + 1 });
  }
  return [...alerts.values()];
}

/** The overlay's address was changed, or it never was one. */
const closed = () => new ApiError(401, 'overlay_closed', 'This overlay address does not work.');

/**
 * The stream overlay (plan 9.7, T39). `GET /o` is the page that OBS shows, the same for everybody:
 * whose it is stands behind the `#` of its address, which no browser sends. `POST /o/ticket` takes
 * that token once, in a body, and gives a ticket for it and where the streamer wants things. A
 * ticket is good for a while and for a new one later, but only while the token it came from is.
 *
 * `GET /o/events` says what is new, every few seconds and to every overlay there is. So a streamer
 * is looked up once a second at most, however many ask, together with all others who are due, and
 * nothing else on the way needs the database: the ticket says whose it is, and the look says whether
 * its token is still live. An answer that would say what the overlay knows already is a 304. The
 * overlay tells us what it has by the `ETag` it got, since nothing on the way may keep an answer.
 */
export function overlayRoutes({
  sql,
  sealing,
  page,
  clock = () => new Date(),
  elapsed,
}: OverlayDeps) {
  const kept = keepAnswers<OverlayState | null>(OVERLAY_ANSWER_SECONDS, {
    most: STREAMERS_KEPT,
    ...(elapsed ? { clock: elapsed } : {}),
  });
  const look = gather((creators) => overlayStates(sql, creators, clock()), LOOKS);
  /** Whom a request's token or ticket stands for. */
  const passOf = async ({ token, ticket }: TicketRequest, now: Date): Promise<OverlayPass> => {
    if (token !== undefined) return (await overlayOfToken(sql, token)) ?? refuse();
    const read = readOverlayTicket(sealing, ticket ?? '', now);
    return (read?.renews ? await overlayOfTicket(sql, read) : null) ?? refuse();
  };
  const refuse = (): never => {
    throw closed();
  };
  const html = Buffer.from(page.html);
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
        .send(html),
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

    scope.get(
      '/events',
      {
        // Every overlay asks every few seconds. The log has what goes wrong, and not each of those.
        logLevel: 'warn',
        schema: { querystring: EventsQuery, response: { 200: EventsAnswer } },
      },
      async (request, reply) => {
        const now = clock();
        const [, ticket = ''] = /^Bearer (\S+)$/.exec(request.headers.authorization ?? '') ?? [];
        const read = readOverlayTicket(sealing, ticket, now);
        if (!read?.asks) throw closed();
        const { creatorId, tokenId } = read;
        const state = await kept(creatorId, async () => (await look(creatorId)) ?? null);
        if (state?.tokenId !== tokenId) throw closed();
        const { switches } = request.server;
        if (!switches)
          throw new Error('the overlay needs the kill switches: give buildServer them');
        const { code, last, counter, version } = state;
        // What comes in while alerts are paused is never shown, not even afterwards.
        const quiet = code === null || (await switches.isPaused('overlay_alerts'));
        const answer: EventsAnswer = {
          cursor: cursorOf(last),
          code,
          alerts: quiet ? [] : alertsOf(state.events, after(request.query.since, last)),
          counter: code === null ? null : counter,
          layout: version,
        };
        const tag = `"${createHash('sha256').update(JSON.stringify(answer)).digest('base64url').slice(0, 22)}"`;
        reply.headers({ 'cache-control': 'no-store', etag: tag });
        // Whoever compresses an answer on its way marks our tag as weak, and it means the same here
        // (RFC 9110, 13.1.2).
        if (request.headers['if-none-match']?.replace(/^W\//, '') === tag)
          return (reply as FastifyReply).code(304).send();
        return answer;
      },
    );
  };
}
