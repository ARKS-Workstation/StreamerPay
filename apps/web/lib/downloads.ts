import { buildsEnvironmentSchema, loadEnvironment } from '@sp/config';
import { giveDownload, type BuildStore, type DownloadResult, type SessionStore } from '@sp/db';
import type { Logger } from '@sp/domain';
import { buildsStorage } from '@sp/integrations';
import type postgres from 'postgres';
import { z } from 'zod';

import { webSessionStore, webSql } from './db';
import { errorResponse, readJsonBody } from './http';
import { requestLogger } from './log';
import { currentSession } from './session';
import { tooManyTries } from './too-many';

/**
 * Downloads from the library (plan 6.5, Buyer Terms 9). The page asks here each time somebody
 * presses Download, and then opens the link it gets. The update prompt in the games asks the game
 * API instead; both follow `giveDownload`.
 */
export interface DownloadDeps {
  sql: postgres.Sql;
  sessions: SessionStore;
  /** The `builds` bucket, with a key that can only read; null until there is one. */
  builds: BuildStore | null;
  clock?: () => Date;
  logger?: Logger;
}

let bucket: BuildStore | null | undefined;

const webDeps = (): DownloadDeps => ({
  sql: webSql(),
  sessions: webSessionStore(),
  builds: (bucket ??= buildsStorage(loadEnvironment(buildsEnvironmentSchema))),
});

/** What `POST /library/downloads` takes. `licence` is the ID of a copy in their library. */
const wanted = z.object({
  licence: z.uuid(),
  platform: z.enum(['windows', 'macos']),
  channel: z.enum(['stable', 'playtest', 'early']),
});

/** What it gives: one build, and the link to it. */
export interface DownloadLink {
  url: string;
  /** How long it starts a download: a browser's clock may be off, so no time of day. */
  lastsSeconds: number;
  fileName: string;
  version: string;
  size: number;
  sha256: string;
}

type Refused = Exclude<DownloadResult['status'], 'given' | 'rate_limited'>;
/** Why there is no link, by the codes the game API has for the same. */
const REFUSED: Record<Refused, [status: number, code: string, message: string]> = {
  no_licence: [403, 'no_licence', 'This game isn’t in your library.'],
  ended: [403, 'licence_ended', 'This copy has ended, so you can’t download it any more.'],
  suspended: [403, 'licence_suspended', 'This copy is on hold. Reload the page to see why.'],
  wrong_kind: [403, 'wrong_licence_kind', 'This copy doesn’t come with these builds.'],
  no_release: [404, 'release_not_found', 'There’s nothing to download here yet.'],
};

export function downloadRoute(getDeps: () => DownloadDeps = webDeps) {
  return async (request: Request): Promise<Response> => {
    const { sql, sessions, builds, clock = () => new Date(), logger } = getDeps();
    const session = await currentSession(request.headers, sessions);
    if (!session) {
      return errorResponse(request, 401, 'signed_out', 'You’re signed out. Sign in again.');
    }
    const body = await readJsonBody(request, 1024);
    if (!body.ok) return body.response;
    const parsed = wanted.safeParse(body.value);
    if (!parsed.success) {
      return errorResponse(request, 400, 'invalid_request', 'The request is malformed.');
    }
    const { licence: entitlementId, platform, channel } = parsed.data;
    const { userId } = session;
    const now = clock();
    const result = await sql.begin((tx) =>
      giveDownload(tx, builds, { entitlementId, userId, platform, channel }, now),
    );
    // Not the link: whoever has it can download the build.
    requestLogger(request.headers, logger).info(
      { event: 'library.download', outcome: result.status },
      'library download',
    );
    if (result.status === 'given') {
      const { expiresAt, sizeBytes: size, ...download } = result.download;
      const lastsSeconds = Math.floor((expiresAt.getTime() - now.getTime()) / 1000);
      const link: DownloadLink = { ...download, size, lastsSeconds };
      return Response.json(link, { headers: { 'Cache-Control': 'no-store' } });
    }
    if (result.status === 'rate_limited') {
      const { retryAfterSeconds } = result;
      return errorResponse(request, 429, 'rate_limited', tooManyTries(retryAfterSeconds), {
        'Retry-After': String(retryAfterSeconds),
      });
    }
    return errorResponse(request, ...REFUSED[result.status]);
  };
}
