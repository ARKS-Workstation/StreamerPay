import { findCreators, type CreatorRow } from '@sp/db';
import type { DateContext } from '@sp/ui/format';
import { z } from 'zod';

import { PLATFORM_NAMES, STANDING, TIER_NAMES } from '../chrome/creator-copy';
import type { CreatorListRow } from '../console-ui/creators';
import { parse, plainText, webConsoleDeps, withConsole, type ConsoleDeps } from './console';
import { consoleMoment } from './leads';
import { readerDateContext } from './reader';

/** A creator's line in a list of creators. */
export function creatorListRow(creator: CreatorRow, dates: DateContext): CreatorListRow {
  const { label, tone } = STANDING[creator.standing];
  return {
    id: creator.id,
    name: creator.name,
    handle: creator.handle,
    code: creator.code ?? '',
    channels: creator.platforms.map((platform) => PLATFORM_NAMES[platform]).join(', '),
    tier: TIER_NAMES[creator.tier],
    standing: creator.standing,
    standingLabel: label,
    standingTone: tone,
    openCases: creator.openCases,
    joined: consoleMoment(dates)(creator.joinedAt),
  };
}

/** The most creators one search shows. */
export const CREATORS_FOUND = 20;

/**
 * POST `{ find }`: the creators whose page, code, channel or address holds what a founder typed
 * (plan 14.2). A POST, so that no address stands in a link, a browser's history or a server's log.
 */
export function findCreatorsRoute(
  getDeps: () => ConsoleDeps & { dates: () => Promise<DateContext> } = () => ({
    ...webConsoleDeps(),
    dates: readerDateContext,
  }),
) {
  return (request: Request): Promise<Response> =>
    withConsole<object>(async () => {
      const { sql, dates } = getDeps();
      const body = await parse(request, z.object({ find: plainText(200) }));
      if (!body.ok) return body.response;
      const [found, reading] = await Promise.all([
        findCreators(sql, body.value.find, CREATORS_FOUND + 1),
        dates(),
      ]);
      return Response.json(
        {
          creators: found
            .slice(0, CREATORS_FOUND)
            .map((creator) => creatorListRow(creator, reading)),
          more: found.length > CREATORS_FOUND,
        },
        { headers: { 'Cache-Control': 'no-store' } },
      );
    }, getDeps)(request, {});
}
