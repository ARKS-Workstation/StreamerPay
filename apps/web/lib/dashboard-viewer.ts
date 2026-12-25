import {
  canReplaceAddress,
  creatorMail,
  creatorSeenLive,
  DASHBOARD_DEFAULTS,
  dashboardSettings,
  listStoreGames,
  unreadNotices,
  type DashboardSettings,
  type SeenLive,
  type UnreadNotices,
} from '@sp/db';
import { creatorPagePath, gamePath, JOIN_PATH } from '@sp/domain';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { cache } from 'react';

import type { AccountNews } from '../dashboard-ui/account-news';
import type { MilestoneCardView } from '../dashboard-ui/milestones';
import type { ShortcutLinks } from '../dashboard-ui/shortcuts';
import { hasDashboard, openCreator, type DashboardCreator } from './creator';
import { webSql } from './db';
import { webPublicOrigin } from './env';
import { CHANNEL_CHECK_PATH, JOIN_BY_CODE_PATH, TERMS_PATH } from './join';
import { milestoneCard } from './milestones';
import { readerDateContext } from './reader';

/** Whose streamer's account the request is signed in to, and how; read once per request. */
const requestCreator = cache(async () => openCreator(await headers()));

/**
 * The creator a dashboard page is for, read once per request. Someone who has not finished signing
 * up goes back to the step they are at: signed out, to `/join`; without a proved channel, to its
 * check; never having agreed to the terms, to those. A creator who agreed to an earlier version
 * carries on: a new version asks at the next sign-in (plan 9.1), not in the middle of a visit. Who
 * came with the code of an email has no dashboard (`currentCreator`), and `/join` tells them.
 */
export const dashboardCreator = cache(async (): Promise<DashboardCreator> => {
  const open = await requestCreator();
  if (!open) redirect(JOIN_PATH);
  if (!open.asStreamer) redirect(JOIN_BY_CODE_PATH);
  const { creator } = open;
  if (!hasDashboard(creator)) redirect(creator.code === null ? CHANNEL_CHECK_PATH : TERMS_PATH);
  return creator;
});

/** The settings of whose account it is, however they signed in; the defaults for anybody else. */
const requestSettings = cache(async (): Promise<DashboardSettings> => {
  const open = await requestCreator();
  return open ? dashboardSettings(webSql(), open.creator.creatorId) : { ...DASHBOARD_DEFAULTS };
});

/** What the frame around every dashboard page needs to know. */
export interface DashboardFrameState {
  /** Someone is signed in as streamers do, at whatever step. */
  signedIn: boolean;
  settings: DashboardSettings;
  live: SeenLive;
  /** Their code and game links, which shortcuts copy from any page (design 8.2). */
  links: ShortcutLinks | null;
  /** What we have to tell them on any page (Creator Terms 26.6, 34.6). */
  news: AccountNews;
  /** What they have reached and not seen yet (design 7.2). */
  milestone: MilestoneCardView | null;
}

/** What the banner says of notices they have not read; not which, on a screen others may see. */
function unreadNews(unread: UnreadNotices, safe: boolean): NonNullable<AccountNews['unread']> {
  const { kinds, newest, shown } = unread;
  const among = (...these: UnreadNotices['kinds']) => kinds.some((kind) => these.includes(kind));
  return {
    newest: newest.id,
    shown,
    count: kinds.length,
    title: safe ? null : newest.subject,
    level: among('suspension', 'closing')
      ? 'danger'
      : among('hold', 'warning', 'sign_in', 'code')
        ? 'warning'
        : 'info',
  };
}

/** The games in dashboard order, read once per request. */
export const dashboardGames = cache(() => listStoreGames(webSql()));

/** The link to a game's page that carries `code`. */
export const gameLink = (slug: string, code: string): string =>
  `${webPublicOrigin()}${gamePath(slug, { code })}`;

/** The link to the creator's own page. */
export const creatorLink = (handle: string): string =>
  `${webPublicOrigin()}${creatorPagePath(handle)}`;

/** The creator's settings, whether they are live, and their links; the defaults for a visitor. */
export const dashboardFrame = cache(async (): Promise<DashboardFrameState> => {
  const open = await requestCreator();
  if (!open?.asStreamer) {
    return {
      signedIn: false,
      settings: { ...DASHBOARD_DEFAULTS },
      live: null,
      links: null,
      news: { unread: null, stopped: null },
      milestone: null,
    };
  }
  const { creator } = open;
  const { creatorId, code } = creator;
  const now = new Date();
  const [settings, live, games, unread, { suppression }] = await Promise.all([
    requestSettings(),
    creatorSeenLive(webSql(), creatorId, now),
    dashboardGames(),
    unreadNotices(webSql(), creatorId),
    creatorMail(webSql(), creatorId, now),
  ]);
  const links = code && {
    code,
    games: games.map(({ slug, title }) => ({ title, url: gameLink(slug, code) })),
  };
  const news: AccountNews = {
    unread: unread && unreadNews(unread, settings.streamerSafe),
    stopped: canReplaceAddress(suppression) ? suppression : null,
  };
  // Whoever is still signing up has a dashboard, and what they reach, once that is done.
  const milestone = hasDashboard(creator)
    ? await milestoneCard(webSql(), {
        ...{ creatorId, now, dates: await readerDateContext() },
        hide: (cents) => (settings.streamerSafe ? null : cents),
      })
    : null;
  return { signedIn: true, settings, live, links: links || null, news, milestone };
});

/**
 * Keeps a private value back while streamer-safe mode is on (design 8.1): an amount, a payout
 * detail, the account email. The component shows the mask for `null` (`Money`, `PrivateText`).
 * Masking there alone would leave the value in the page's source, where Next.js writes everything
 * a page passes on to the browser. A streamer who signed in with the code of an email has the same
 * screen on their stream, so the mode counts for them as well.
 */
export const hidePrivate = cache(async (): Promise<<T>(value: T) => T | null> => {
  const { streamerSafe } = await requestSettings();
  return streamerSafe ? () => null : (value) => value;
});
