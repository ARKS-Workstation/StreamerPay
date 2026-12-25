import type { CrashReportRequest } from '@sp/api-contract';
import { reportCrash, type CrashLogStore } from '@sp/db';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { rateLimited } from '../rate-limit';
import { gameError } from './errors';
import { deviceOf } from './play';
import type { GameApi } from './scope';

export interface CrashOptions {
  /** The `crash-logs` bucket; null until there is a key for it. */
  crashLogs: CrashLogStore | null;
  /** The current time; tests move it. */
  clock?: () => Date;
}

/** Crash reports (plan 8.2, 8.6), which also work before the game is activated. */
export function crashOperations({ crashLogs, clock = () => new Date() }: CrashOptions) {
  return (api: GameApi): void => {
    api.on('reportCrash', {
      before: [limited],
      handle: async ({ db, licence, body }) => {
        const report = {
          crashId: body.crash_id.toLowerCase(),
          game: body.game,
          // With a licence token it is the token that says which install this is.
          installId: licence?.installId ?? body.install_id,
          version: body.version,
          platform: body.platform,
          signatureHash: body.signature_hash,
          occurredAt: new Date(body.occurred_at),
          log: body.log
            ? { contentLength: body.log.content_length, contentType: body.log.content_type }
            : null,
        };
        const result = await reportCrash(db, crashLogs, report, clock());
        if (result.status === 'no_game') return gameError('game_not_found');
        const { upload } = result;
        return {
          crash_id: report.crashId,
          upload: upload && {
            method: 'PUT',
            url: upload.url,
            headers: upload.headers,
            expires_at: upload.expiresAt.toISOString(),
          },
        };
      },
    });
  };
}

const activated = rateLimited('crash.licensed', deviceOf);
const anybody = rateLimited('crash.upload', ({ body }) =>
  (body as CrashReportRequest).install_id.toLowerCase(),
);
/** Nobody vouches for an install before it is activated, so less is taken from it (plan 8.2). */
const limited = (request: FastifyRequest, reply: FastifyReply): Promise<void> =>
  (request.licence ? activated : anybody)(request, reply);
