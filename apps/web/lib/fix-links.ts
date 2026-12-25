import { freeCopies, missingLinks, type MissingLink } from '@sp/db';
import { offerText, shownVideoTitle } from '@sp/domain';

import { dashboardGames } from './dashboard-viewer';
import { webSql } from './db';
import { kitFor } from './text-kit';

/** The most cards on Home: more of them would leave no room for the rest. The next takes its turn. */
const CARDS = 3;

/** A stream or a video whose link is missing, and the text that puts it right (plan 10.4). */
export interface FixLinkCard extends Pick<MissingLink, 'platform' | 'id' | 'checking'> {
  /** Null when it has none that can be read. */
  title: string | null;
  /** The code, the disclosure and the link that says which stream or video it is. */
  text: string;
}

export interface FixLinkCards {
  cards: FixLinkCard[];
  /** The IDs of those whose link works again, for a page that still shows their card. */
  fixed: string[];
}

export async function fixLinkCards(creator: {
  creatorId: string;
  code: string;
}): Promise<FixLinkCards> {
  const { creatorId, code } = creator;
  const sql = webSql();
  const { missing, fixed } = await missingLinks(sql, { creatorId, now: new Date(), limit: CARDS });
  if (missing.length === 0) return { cards: [], fixed };
  const [games, free] = await Promise.all([dashboardGames(), freeCopies(sql, creatorId)]);
  const cards = missing.flatMap(({ platform, id, checking, ...link }) => {
    const game = games.find(({ slug }) => slug === link.game);
    if (!game) return [];
    const title = shownVideoTitle(link.title);
    return [{ platform, id, title, checking, text: offerText(kitFor(game, { code, free }), id) }];
  });
  return { cards, fixed };
}
