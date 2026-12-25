import type { OfflineSession, PlaySession } from '@sp/api-contract';
import {
  addOfflinePlay,
  addPlayedMinute,
  endPlaySession,
  recordChapters,
  startPlaySession,
  type PlayResult,
} from '@sp/db';
import type { FastifyRequest } from 'fastify';

import type { ApiError } from '../errors';
import { rateLimited } from '../rate-limit';
import { gameError } from './errors';
import type { GameApi } from './scope';

export interface PlayOptions {
  /** The current time; tests move it. */
  clock?: () => Date;
}

/** What a game reports while it is played, and what it kept while it was offline (plan 8.2, 8.5). */
export function playOperations({ clock = () => new Date() }: PlayOptions = {}) {
  return (api: GameApi): void => {
    const before = [rateLimited('play.session', deviceOf)];

    api.on('startSession', {
      before,
      handle: async ({ db, licence, body }) => {
        const session = {
          sessionId: body.session_id,
          version: body.version,
          platform: body.platform,
          startedAt: new Date(body.started_at),
        };
        return answer(await startPlaySession(db, licence, session, clock()));
      },
    });

    api.on('sendHeartbeat', {
      before,
      handle: async ({ db, licence, params, body: { seq } }) =>
        answer(await addPlayedMinute(db, licence, { sessionId: params.id, seq }, clock())),
    });

    api.on('endSession', {
      before,
      handle: async ({ db, licence, params, body }) => {
        const end = { sessionId: params.id, endedAt: new Date(body.client_time) };
        return answer(await endPlaySession(db, licence, end, clock()));
      },
    });

    api.on('uploadOfflineSessions', {
      before: [rateLimited('play.batch', deviceOf)],
      handle: async ({ db, licence, body }) => {
        const results = await addOfflinePlay(db, licence, body.sessions.map(asPlayed), clock());
        return {
          results: results.map(({ sessionId, status, minutesAdded, refusal }) => ({
            session_id: sessionId,
            status,
            minutes_added: minutesAdded,
            ...(refusal ? { reason: refusal } : {}),
          })),
        };
      },
    });

    api.on('sendEvents', {
      before: [rateLimited('play.events', deviceOf)],
      handle: async ({ db, licence, body }) => {
        const events = body.events.map((event) => ({
          eventId: event.event_id.toLowerCase(),
          type: event.type,
          chapterId: event.chapter_id,
          occurredAt: new Date(event.occurred_at),
        }));
        const result = await recordChapters(db, licence.entitlementId, events, clock());
        if (result.status === 'too_many') {
          return gameError('rate_limited', { retryAfterSeconds: result.retryAfterSeconds });
        }
        return {
          results: events.map(({ eventId: event_id }, i) => {
            const status = result.events[i] ?? 'accepted';
            return status === 'id_conflict'
              ? { event_id, status: 'rejected', reason: status }
              : { event_id, status };
          }),
        };
      },
    });
  };
}

const asPlayed = (session: OfflineSession) => ({
  sessionId: session.session_id.toLowerCase(),
  version: session.version,
  platform: session.platform,
  startedAt: new Date(session.started_at),
  endedAt: session.ended_at === null ? null : new Date(session.ended_at),
  played: session.played.map(({ from, to }) => ({ from: new Date(from), to: new Date(to) })),
});

/** The account that play is limited by: one licence on one device. */
export const deviceOf = ({ licence }: FastifyRequest): string | null =>
  licence && `${licence.entitlementId}:${licence.installId}`;

function answer(result: PlayResult): PlaySession | ApiError {
  switch (result.status) {
    case 'ok': {
      const { sessionId, startedAt, lastSeq, endedAt } = result.session;
      return {
        session_id: sessionId,
        started_at: startedAt.toISOString(),
        last_seq: lastSeq,
        ended_at: endedAt?.toISOString() ?? null,
      };
    }
    case 'not_found':
      return gameError('session_not_found');
    case 'conflict':
      return gameError('session_conflict');
  }
}
