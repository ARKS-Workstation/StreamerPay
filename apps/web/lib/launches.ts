import { LAUNCH_MAIL_HOURS } from '@sp/config';
import { LaunchError, putOnSale, type LaunchProblem } from '@sp/db';
import { z } from 'zod';

import { parse, plainText, webConsoleDeps, withConsole, type ConsoleDeps } from './console';
import { errorResponse } from './http';
import { askPasskey, passkeyAnswer } from './passkey-check';

/**
 * A founder puts a game on sale (plan 9.5, 14.2, 15 Launch gate), which happens once: it opens the
 * checkout and starts the emails. So it takes their passkey, for the price that the page showed them.
 * Audited where it is done (`@sp/db`).
 */

const STATUS: Readonly<Record<LaunchProblem, number>> = {
  unknown_game: 404,
  on_sale: 409,
  retired: 409,
  no_build: 409,
  price_changed: 409,
};

const launch = z.strictObject({
  mailHours: z.literal(LAUNCH_MAIL_HOURS),
  /** US cents, as the page had it. */
  priceCents: z.string().regex(/^\d{1,9}$/),
  reason: plainText(500),
  passkey: passkeyAnswer.optional(),
});

export function launchRoutes(getDeps: () => ConsoleDeps = webConsoleDeps) {
  return {
    /** POST `{ mailHours, priceCents, reason, passkey? }`: puts the game on sale from now on. */
    putOnSale: (request: Request, game: string) =>
      withConsole<object>(async (_request, _context, { founder }) => {
        const deps = getDeps();
        const now = (deps.clock ?? (() => new Date()))();
        const body = await parse(request, launch);
        if (!body.ok) return body.response;
        const { mailHours, priceCents, reason, passkey } = body.value;
        const change = { action: 'game.launch', input: { game, mailHours, priceCents } };
        const asked = await askPasskey(request, deps, founder, change, passkey, now);
        if (asked) return asked;
        try {
          const by = { founderId: founder.userId, reason, now };
          const input = { game, mailHours, priceCents: BigInt(priceCents) };
          const result = await putOnSale(deps.sql, input, by);
          return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
        } catch (error) {
          if (!(error instanceof LaunchError)) throw error;
          return errorResponse(request, STATUS[error.code], error.code, error.message);
        }
      }, getDeps)(request, {}),
  };
}
