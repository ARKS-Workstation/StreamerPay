import { creatorPage, type CreatorPage } from '@sp/db';
import { readCreatorHandle } from '@sp/domain';
import { cache } from 'react';

import { webSql } from './db';

/**
 * The streamer whose page an address names (`/c/<handle>`, plan 9.9), or null when there is none,
 * read once per request however many parts of the page ask. A handle may be typed in capitals.
 */
export const creatorAt = cache(async (rawHandle: string): Promise<CreatorPage | null> => {
  const handle = readCreatorHandle(rawHandle);
  return handle ? creatorPage(webSql(), handle) : null;
});

/** How the buyer's code stands to the streamer's whose page this is (T11). */
export interface CodeOnPage {
  /** The streamer's: the one applied, or else their primary one. */
  code: string;
  /** Whether the buyer goes on with it. */
  applied: boolean;
  /** Another streamer's code, which came from a link and so holds its place. */
  other: string | null;
}

export function codeOnPage(
  creator: Pick<CreatorPage, 'creatorId' | 'code'>,
  current: { code: string; creatorId: string } | null,
): CodeOnPage {
  if (current?.creatorId === creator.creatorId) {
    return { code: current.code, applied: true, other: null };
  }
  return { code: creator.code, applied: false, other: current?.code ?? null };
}
