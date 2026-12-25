import { markNoticesSeen, type SessionStore } from '@sp/db';
import type postgres from 'postgres';
import { z } from 'zod';

import { currentCreator } from './creator';
import { webSessionStore, webSql } from './db';
import { errorResponse, readJsonBody } from './http';

export interface NoticesDeps {
  sql: postgres.Sql;
  sessions: SessionStore;
  clock?: () => Date;
}

const seen = z.object({
  /** The newest notice that was on the page: one that came since stays new. */
  newest: z.uuid(),
  /** They opened the notices, rather than saw that there are some. */
  read: z.boolean(),
});

/** What `POST /dashboard/notices/seen` takes. */
export type NoticesSeenBody = z.infer<typeof seen>;

/**
 * Notes that a creator's dashboard showed them our notices, or that they opened them there. A
 * period can begin with it (Terms 34.8), so the page posts this once it is on the screen: a page
 * that was only fetched ahead marks nothing.
 */
export function noticesSeenRoute(
  getDeps: () => NoticesDeps = () => ({ sql: webSql(), sessions: webSessionStore() }),
) {
  return async (request: Request): Promise<Response> => {
    const { sql, sessions, clock = () => new Date() } = getDeps();
    const creator = await currentCreator(request.headers, { sql, sessions });
    if (!creator) {
      return errorResponse(request, 401, 'signed_out', 'You’re signed out. Sign in again.');
    }
    const body = await readJsonBody(request, 1024);
    if (!body.ok) return body.response;
    const parsed = seen.safeParse(body.value);
    if (!parsed.success) {
      return errorResponse(request, 400, 'invalid_request', 'The request is malformed.');
    }
    await markNoticesSeen(sql, creator.creatorId, { ...parsed.data, now: clock() });
    return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  };
}
