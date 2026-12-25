import {
  endPlaytest,
  FreeCopyError,
  giveReviewCopy,
  openPlaytest,
  takeBackReviewCopy,
  tellOfPlaytest,
  type FounderChange,
  type FreeCopyProblem,
} from '@sp/db';
import type postgres from 'postgres';
import { z } from 'zod';

import { parse, plainText, webConsoleDeps, withConsole, type ConsoleDeps } from './console';
import { errorResponse } from './http';

/**
 * The console's free copies (plan 4.1, 9.2, T36): a founder opens and ends a game's playtest, has us
 * tell people of it, and gives review copies. Each change has a reason and is audited (`@sp/db`).
 */

const STATUS: Readonly<Record<FreeCopyProblem, number>> = {
  unknown_game: 404,
  unknown_copy: 404,
  after_launch: 409,
  unchanged: 409,
  not_running: 409,
  told: 409,
  no_build: 409,
  no_wording: 409,
  has_one: 409,
  ended: 409,
  in_use: 409,
  in_past: 422,
  too_far: 422,
  email: 422,
};

const reason = plainText(500);
const slug = z.string().max(64);

export function freeCopyRoutes(getDeps: () => ConsoleDeps = webConsoleDeps) {
  /** Makes a founder's change once the body is right, and says why if it cannot be made. */
  const change = <T extends { reason: string }>(
    request: Request,
    schema: z.ZodType<T>,
    make: (sql: postgres.Sql, input: T, by: FounderChange) => Promise<unknown>,
  ) =>
    withConsole<object>(async (_request, _context, { founder }) => {
      const { sql, clock = () => new Date() } = getDeps();
      const body = await parse(request, schema);
      if (!body.ok) return body.response;
      const by = { founderId: founder.userId, reason: body.value.reason, now: clock() };
      try {
        const result = (await make(sql, body.value, by)) ?? {};
        return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
      } catch (error) {
        if (!(error instanceof FreeCopyError)) throw error;
        return errorResponse(request, STATUS[error.code], error.code, error.message);
      }
    }, getDeps)(request, {});

  return {
    /** POST `{ endsAt, reason }`: opens the game's playtest until then, or moves its end. */
    openPlaytest: (request: Request, game: string) =>
      change(
        request,
        z.object({ endsAt: z.string().datetime({ offset: true }), reason }),
        (sql, { endsAt }, by) => openPlaytest(sql, { game, endsAt: new Date(endsAt) }, by),
      ),

    /** POST `{ reason }`: has us tell creators and leads that the playtest is open. */
    tellOfPlaytest: (request: Request, game: string) =>
      change(request, z.object({ reason }), (sql, _input, by) => tellOfPlaytest(sql, game, by)),

    /** POST `{ reason }`: ends the playtest now, and its copies. */
    endPlaytest: (request: Request, game: string) =>
      change(request, z.object({ reason }), (sql, _input, by) => endPlaytest(sql, game, by)),

    /** POST `{ email, game, reason }`: gives whoever has this address a review copy. */
    giveReviewCopy: (request: Request) =>
      change(
        request,
        z.object({ email: z.string().max(320), game: slug, reason }),
        (sql, { email, game }, by) => giveReviewCopy(sql, { email, game }, by),
      ),

    /** POST `{ reason }`: takes back a review copy that nobody has used. */
    takeBackReviewCopy: (request: Request, id: string) =>
      change(request, z.object({ reason }), (sql, _input, by) => takeBackReviewCopy(sql, id, by)),
  };
}
