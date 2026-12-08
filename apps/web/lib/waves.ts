import { scheduleWave, setWavePaused, unscheduleWave, WaveError, type Wave } from '@sp/db';
import { z } from 'zod';

import { parse, plainText, webConsoleDeps, withConsole, type ConsoleDeps } from './console';
import { errorResponse } from './http';

/**
 * The console's waves (plan 11.2, P21, 14.2 Leads): a founder schedules a weekly wave of 100 to
 * 300 leads, pauses or resumes one, or unschedules one that has not started, with a reason. Every
 * change is audited (`@sp/db`).
 */

/** Conflicts with the wave's state are 409; rules the request breaks are 422. */
const CONFLICTS = new Set(['already_paused', 'not_paused', 'unscheduled', 'started']);

const waveError = (request: Request, error: WaveError) =>
  errorResponse(
    request,
    error.code === 'not_found' ? 404 : CONFLICTS.has(error.code) ? 409 : 422,
    error.code,
    error.message,
  );

const json = (wave: Wave) =>
  Response.json(
    { id: wave.id, leads: wave.leads, paused: wave.pausedAt !== null },
    { headers: { 'Cache-Control': 'no-store' } },
  );

export function waveRoutes(getDeps: () => ConsoleDeps = webConsoleDeps) {
  const now = (deps: ConsoleDeps) => (deps.clock ?? (() => new Date()))();
  const run = async (request: Request, body: () => Promise<Wave>) => {
    try {
      return json(await body());
    } catch (error) {
      if (error instanceof WaveError) return waveError(request, error);
      throw error;
    }
  };

  return {
    /** POST `{ startsAt, size, reason }`: schedules a wave of the leads waiting longest. */
    schedule: (request: Request) =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        const body = await parse(
          request,
          z.object({
            startsAt: z.string().datetime({ offset: true }),
            size: z.number().int().min(1).max(10_000),
            reason: plainText(500),
          }),
        );
        if (!body.ok) return body.response;
        return run(request, () =>
          scheduleWave(
            deps.sql,
            { startsAt: new Date(body.value.startsAt), size: body.value.size },
            { founderId: founder.userId, reason: body.value.reason, now: now(deps) },
          ),
        );
      }, getDeps)(request, {}),

    /** POST `{ reason }`: pauses a wave; its leads get nothing until it resumes. */
    pause: (request: Request, id: string) => setPaused(request, id, true),

    /** POST `{ reason }`: resumes a paused wave; only new bounces or complaints pause it again. */
    resume: (request: Request, id: string) => setPaused(request, id, false),

    /** POST `{ reason }`: unschedules a wave that has not started; its leads go back to waiting. */
    unschedule: (request: Request, id: string) =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        const body = await parse(request, z.object({ reason: plainText(500) }));
        if (!body.ok) return body.response;
        if (!z.string().uuid().safeParse(id).success) {
          return errorResponse(request, 404, 'not_found', 'There is no such wave.');
        }
        return run(request, () =>
          unscheduleWave(deps.sql, id, {
            founderId: founder.userId,
            reason: body.value.reason,
            now: now(deps),
          }),
        );
      }, getDeps)(request, {}),
  };

  function setPaused(request: Request, id: string, paused: boolean) {
    return withConsole<object>(async (_request, _context, { founder }) => {
      const deps = getDeps();
      const body = await parse(request, z.object({ reason: plainText(500) }));
      if (!body.ok) return body.response;
      if (!z.string().uuid().safeParse(id).success) {
        return errorResponse(request, 404, 'not_found', 'There is no such wave.');
      }
      return run(request, () =>
        setWavePaused(deps.sql, id, paused, {
          founderId: founder.userId,
          reason: body.value.reason,
          now: now(deps),
        }),
      );
    }, getDeps)(request, {});
  }
}
