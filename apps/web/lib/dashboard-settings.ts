import { PROVEN_SELLER_MIN_CENTS } from '@sp/config';
import {
  creatorSeenLive,
  pauseCreatorMail,
  saveCreatorMailChoice,
  saveDashboardSetting,
  savePerk,
  type SessionStore,
} from '@sp/db';
import { PREFERENCE_CATEGORIES, type PreferenceCategory } from '@sp/domain';
import { formatMoney } from '@sp/ui/format';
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
  setting: z.enum([
    // How their dashboard behaves.
    'shortcuts',
    'streamerSafe',
    'streamerSafeAuto',
    'callOffer',
    // The perks of a proven seller (plan 9.11).
    'earlyBuilds',
    'liveNow',
    // The kinds of email they get, and the pause of all of those (T32).
    ...PREFERENCE_CATEGORIES,
    'mailPaused',
  ]),
  on: z.boolean(),
  /** For streamer-safe mode off while live: they held it for a second, or said so in a dialog. */
  sure: z.boolean().optional(),
});

/** Why a perk stays off (design 7.2): a page may be older than what it takes. */
const PERK_REFUSED = {
  locked: `This unlocks once you’ve cleared ${formatMoney(BigInt(PROVEN_SELLER_MIN_CENTS))} in commission from different buyers.`,
  limited: 'This opens once your channel is at full tier.',
} as const;

/** What `POST /dashboard/settings/save` takes. */
export type SettingChange = z.infer<typeof change>;

const isMailSwitch = (setting: SettingChange['setting']): setting is PreferenceCategory =>
  (PREFERENCE_CATEGORIES as readonly string[]).includes(setting);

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
    if (setting === 'streamerSafe' && !on && !sure) {
      const live = await creatorSeenLive(sql, creator.creatorId, now);
      if (live) {
        return live === 'live'
          ? errorResponse(request, 409, 'live', 'You’re live. Hold for 1 second to turn it off.')
          : errorResponse(
              request,
              409,
              'maybe_live',
              'You may be live. Hold for 1 second to turn it off.',
            );
      }
    }
    if (setting === 'earlyBuilds' || setting === 'liveNow') {
      const saved = await savePerk(sql, creator.creatorId, setting, on, now);
      if (saved !== 'saved') return errorResponse(request, 409, saved, PERK_REFUSED[saved]);
    } else if (setting === 'mailPaused') await pauseCreatorMail(sql, creator.creatorId, on, now);
    else if (isMailSwitch(setting)) {
      await saveCreatorMailChoice(sql, creator.creatorId, setting, on, now);
    } else await saveDashboardSetting(sql, creator.creatorId, setting, on, now);
    return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  };
}
