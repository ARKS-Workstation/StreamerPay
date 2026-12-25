import { missingLinks, type MissingLink } from '@sp/db';
import { shownVideoTitle } from '@sp/domain';

import { webSql } from './db';
import { webPublicOrigin } from './env';

/** The most cards on Home: more of them would leave no room for the rest. The next takes its turn. */
const CARDS = 3;

/** A stream or a video whose link is missing, and the text that puts it right (plan 10.4). */
export interface FixLinkCard extends Pick<MissingLink, 'platform' | 'id' | 'checking' | 'text'> {
  /** Null when it has none that can be read. */
  title: string | null;
}

export interface FixLinkCards {
  cards: FixLinkCard[];
  /** The IDs of those whose link works again, for a page that still shows their card. */
  fixed: string[];
}

export async function fixLinkCards(creatorId: string): Promise<FixLinkCards> {
  const { missing, fixed } = await missingLinks(webSql(), {
    ...{ creatorId, now: new Date(), limit: CARDS, origin: webPublicOrigin() },
  });
  const cards = missing.map(({ platform, id, title, checking, text }) => ({
    ...{ platform, id, title: shownVideoTitle(title), checking, text },
  }));
  return { cards, fixed };
}
