import {
  PageChangeError,
  putBackPagePart,
  takeDownPagePart,
  type FounderChange,
  type PageChangeProblem,
  type PagePlace,
  type PageTakedown,
} from '@sp/db';
import { readCreatorHandle } from '@sp/domain';
import type postgres from 'postgres';
import { z } from 'zod';

import { parse, plainText, webConsoleDeps, withConsole, type ConsoleDeps } from './console';
import { errorResponse } from './http';

/**
 * Taking a creator's page, its picture or a video on it down after a report (Creator Terms 24.5),
 * and putting it back. A founder does it on the console, with a reason, and it is audited
 * (`@sp/db`).
 */

const STATUS: Readonly<Record<PageChangeProblem, number>> = {
  unknown_page: 404,
  unknown_video: 404,
  down_already: 409,
  not_down: 409,
};

const change = z
  .object({
    handle: z.string().max(20),
    part: z.enum(['page', 'picture', 'video']),
    videoId: z.string().min(1).max(64).nullable(),
    reason: plainText(500),
  })
  .refine(({ part, videoId }) => (part === 'video') === (videoId !== null), 'a video has an ID');

export function pageTakedownRoutes(getDeps: () => ConsoleDeps = webConsoleDeps) {
  const make = (
    request: Request,
    act: (sql: postgres.Sql, place: PagePlace, by: FounderChange) => Promise<void>,
  ) =>
    withConsole<object>(async (_request, _context, { founder }) => {
      const { sql, clock = () => new Date() } = getDeps();
      const body = await parse(request, change);
      if (!body.ok) return body.response;
      const { reason, ...place } = body.value;
      try {
        await act(sql, place, { founderId: founder.userId, reason, now: clock() });
      } catch (error) {
        if (!(error instanceof PageChangeError)) throw error;
        return errorResponse(request, STATUS[error.code], error.code, error.message);
      }
      return Response.json({}, { headers: { 'Cache-Control': 'no-store' } });
    }, getDeps)(request, {});

  return {
    /** POST `{ handle, part, videoId, reason }`: nobody sees it any more. */
    takeDown: (request: Request) => make(request, takeDownPagePart),
    /** POST the same: it shows again. */
    putBack: (request: Request) => make(request, putBackPagePart),
  };
}

/** What we did, as the creator reads it on their dashboard. */
export function takenDownWords({ part, title }: Pick<PageTakedown, 'part' | 'title'>): string {
  switch (part) {
    case 'page':
      return 'We took your page down';
    case 'picture':
      return 'We took your picture off your page';
    case 'video':
      return title ? `We took the video “${title}” off your page` : 'We took a video off your page';
  }
}

/**
 * The handle in what a founder pastes from a report: the page's address, with whatever hangs from
 * it, or the name at its end alone. Null when it could be nobody's.
 */
export function reportedHandle(raw: string): string | null {
  const inAddress = /(?:^|\/)c\/([^/?#\s]+)/i.exec(raw)?.[1];
  return readCreatorHandle(inAddress ?? raw.trim().replace(/^@/, ''));
}
