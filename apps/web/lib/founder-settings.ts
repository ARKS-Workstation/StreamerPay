import { setFounderShortcuts } from '@sp/db';
import { z } from 'zod';

import { parse, webConsoleDeps, withConsole, type ConsoleDeps } from './console';

/**
 * POST `{ on }`: switches the console's single-key shortcuts on or off for the founder who asks
 * (design 8.2, WCAG 2.1.4), on every device of theirs.
 */
export function founderShortcutsRoute(getDeps: () => ConsoleDeps = webConsoleDeps) {
  return (request: Request): Promise<Response> =>
    withConsole<object>(async (_request, _context, { founder }) => {
      const body = await parse(request, z.strictObject({ on: z.boolean() }));
      if (!body.ok) return body.response;
      await setFounderShortcuts(getDeps().sql, founder.userId, body.value.on);
      return Response.json({}, { headers: { 'Cache-Control': 'no-store' } });
    }, getDeps)(request, {});
}
