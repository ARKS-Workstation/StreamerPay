import {
  creatorContent,
  isPreLaunch,
  streamerRecaps,
  takenOffPage,
  type ContentItem,
  type GamePicture,
} from '@sp/db';
import {
  creatorPagePath,
  gamePath,
  shownVideoTitle,
  videoPageUrl,
  type LinkHealth,
} from '@sp/domain';

import type { DashboardCreator } from './creator';
import { dashboardGames } from './dashboard-viewer';
import { webSql } from './db';
import { webPublicOrigin } from './env';
import type { MoneyReader } from './money';
import { ownVideoPicturePath } from './own-videos';
import { recapView, type RecapView } from './recap';

/** A stream or a video as the dashboard shows it (plan 9.4, design 7.2). */
export interface ContentRow {
  platform: ContentItem['platform'];
  id: string;
  /** Null when it has none that can be read. */
  title: string | null;
  /** The name of its game; null when it does not say which one it is about. */
  game: string | null;
  at: Date | null;
  live: boolean;
  link: LinkHealth;
  /** How many sales came from it. Null while it cannot have any: its game is not out yet. */
  sales: number | null;
  /** Where to watch it. Null for a stream: on its channel it is gone once it is over. */
  url: string | null;
  /** Its own picture, at our address; a stream has the game's instead. */
  picture: string | null;
  art: GamePicture | null;
  /**
   * What to copy: the link that says which stream or video it was opened from (9.3), or the code
   * where no link can be opened (10.5). Null while there is no page it could lead to.
   */
  copy: { what: 'link' | 'code'; value: string } | null;
  /** What it brought by its recap (9.10); null without a sale by then, and where it is not shown. */
  recap: RecapView | null;
}

/** What the rows of one creator have in common. */
export interface RowsOf {
  origin: string;
  code: string;
  handle: string;
  /** The games that have a page, and whether they can be bought there. */
  games: readonly {
    slug: string;
    title: string;
    capsule: GamePicture | null;
    onSale: boolean;
  }[];
  /** The creator's own page is there: nobody has taken it down. */
  hasPage: boolean;
}

export function contentRow(
  item: ContentItem,
  of: RowsOf,
  recap: RecapView | null = null,
): ContentRow {
  const { platform, id, at, live, link } = item;
  const game = of.games.find(({ slug }) => slug === item.game?.slug);
  const video = platform === 'youtube';
  const canSell = game ? game.onSale : item.game === null && of.games.some(({ onSale }) => onSale);
  const path = game
    ? gamePath(game.slug, { code: of.code, tag: id })
    : of.hasPage
      ? creatorPagePath(of.handle, id)
      : null;
  return {
    ...{ platform, id, at, live, link },
    // Links in a Short cannot be opened, so none of its sales can be told from others.
    sales: item.sales > 0 || (canSell && link !== 'code_only') ? item.sales : null,
    title: shownVideoTitle(item.title),
    game: item.game?.title ?? null,
    url: video ? videoPageUrl(id) : null,
    picture: video ? ownVideoPicturePath(id) : null,
    art: video ? null : (game?.capsule ?? null),
    copy:
      link === 'code_only'
        ? { what: 'code', value: of.code }
        : path === null
          ? null
          : { what: 'link', value: `${of.origin}${path}` },
    recap: recap && recap.sales > 0 ? recap : null,
  };
}

/**
 * `limit` rows of the creator's content after the first `skip`, and whether there are more. For a
 * `reader` they have their recaps too.
 */
export async function contentRows(
  { creatorId, code, handle }: Pick<DashboardCreator, 'creatorId' | 'code' | 'handle'>,
  { skip = 0, limit, reader = null }: { skip?: number; limit: number; reader?: MoneyReader | null },
): Promise<{ rows: ContentRow[]; more: boolean }> {
  const [sql, now] = [webSql(), new Date()];
  const { items, more } = await creatorContent(sql, { creatorId, now, skip, limit });
  if (items.length === 0) return { rows: [], more };
  const [games, off, recaps] = await Promise.all([
    dashboardGames(),
    takenOffPage(sql, creatorId),
    reader ? streamerRecaps(sql, { creatorId, now }, { ids: items.map(({ id }) => id) }) : [],
  ]);
  const hasPage = !off.some(({ part }) => part === 'page');
  const of: RowsOf = {
    ...{ origin: webPublicOrigin(), code, handle, hasPage },
    games: games.map((game) => ({ ...game, onSale: !isPreLaunch(game) })),
  };
  const recapOf = ({ platform, id }: ContentItem) => {
    const recap = recaps.find((one) => one.platform === platform && one.id === id);
    return recap && reader ? recapView(recap, reader) : null;
  };
  return { rows: items.map((item) => contentRow(item, of, recapOf(item))), more };
}

/** The page of the list that an address asks for, the first one unless it names another. */
export function pageNumber(raw: string | string[] | undefined): number {
  return typeof raw === 'string' && /^[1-9]\d{0,3}$/.test(raw) ? Number(raw) : 1;
}
