import { BADGE_OPACITY } from '@sp/config';
import { saveBadgeSettings, type SessionStore } from '@sp/db';
import type postgres from 'postgres';
import { z } from 'zod';

import { currentCreator, hasDashboard } from './creator';
import { webSessionStore, webSql } from './db';
import { errorResponse, readJsonBody } from './http';

/** What a creator sets about the badge in their games (plan 9.6, P15; design 7.2, 8.4). */
export interface BadgeDeps {
  sql: postgres.Sql;
  sessions: SessionStore;
  clock?: () => Date;
}

const change = z
  .strictObject({
    enabled: z.boolean(),
    /** Null leaves it to each game. */
    corner: z.enum(['top_left', 'top_right', 'bottom_left', 'bottom_right']).nullable(),
    size: z.enum(['S', 'M', 'L']),
    opacity: z.int().min(BADGE_OPACITY.min).max(BADGE_OPACITY.max),
    saleFlash: z.boolean(),
  })
  .partial()
  .refine((wanted) => Object.keys(wanted).length > 0);

/** What the route takes: one thing or several. */
export type BadgeSave = z.input<typeof change>;

/** POST: changes what it names. A game that runs has it when it next asks. */
export function saveBadgeRoute(
  getDeps: () => BadgeDeps = () => ({ sql: webSql(), sessions: webSessionStore() }),
) {
  return async (request: Request): Promise<Response> => {
    const { sql, sessions, clock = () => new Date() } = getDeps();
    const creator = await currentCreator(request.headers, { sql, sessions });
    if (!creator || !hasDashboard(creator)) {
      return errorResponse(request, 401, 'signed_out', 'You’re signed out. Sign in again.');
    }
    const body = await readJsonBody(request, 1024);
    if (!body.ok) return body.response;
    const wanted = change.safeParse(body.value);
    if (!wanted.success) {
      return errorResponse(request, 400, 'invalid_request', 'The request is malformed.');
    }
    await saveBadgeSettings(sql, creator.creatorId, wanted.data, clock());
    return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  };
}
