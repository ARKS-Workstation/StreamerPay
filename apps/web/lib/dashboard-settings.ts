import { isCreatorLive, saveDashboardSetting, type SessionStore } from '@sp/db';
import type postgres from 'postgres';
import { z } from 'zod';

import { currentCreator } from './creator';
import { webSessionStore, webSql } from './db';
import { errorResponse, readJsonBody } from './http';

/** The creator's own settings, changed from the dashboard (design 7.3, 8.1, 8.2). */
export interface DashboardSettingsDeps {
  sql: postgres.Sql;
  sessions: SessionStore;
  clock?: () => Date;
}

const change = z.object({
  setting: z.enum(['shortcuts', 'streamerSafe', 'streamerSafeAuto']),
  on: z.boolean(),
  /** For streamer-safe mode off while live: they held it for a second, or said so in a dialog. */
  sure: z.boolean().optional(),
});

/** What `POST /dashboard/settings/save` takes. */
export type SettingChange = z.infer<typeof change>;

/**
 * Saves one setting. Streamer-safe mode does not go off while they are live unless they are sure:
 * a page opened before the stream does not know they are, so the last word is here (design 8.1).
 */
export function saveSettingRoute(
  getDeps: () => DashboardSettingsDeps = () => ({ sql: webSql(), sessions: webSessionStore() }),
) {
  return async (request: Request): Promise<Response> => {
    const { sql, sessions, clock = () => new Date() } = getDeps();
    const creator = await currentCreator(request.headers, { sql, sessions });
    if (!creator) {
      return errorResponse(request, 401, 'signed_out', 'You’re signed out. Sign in again.');
    }
    const body = await readJsonBody(request, 1024);
    if (!body.ok) return body.response;
    const parsed = change.safeParse(body.value);
    if (!parsed.success) {
      return errorResponse(request, 400, 'invalid_request', 'The request is malformed.');
    }
    const { setting, on, sure = false } = parsed.data;
    const now = clock();
    if (
      setting === 'streamerSafe' &&
      !on &&
      !sure &&
      (await isCreatorLive(sql, creator.creatorId, now))
    ) {
      return errorResponse(request, 409, 'live', 'You’re live. Hold for 1 second to turn it off.');
    }
    await saveDashboardSetting(sql, creator.creatorId, setting, on, now);
    return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  };
}
