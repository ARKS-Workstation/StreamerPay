/**
 * The addresses of the store's pages (plan 2 T10, 9.1 P13). Every link to a game's page is built
 * here and nowhere else, so a page can move to another address without a hunt through the code.
 */

/** `games.slug`, as the database checks it: permanent, whatever the game's display name becomes. */
export const GAME_SLUG = /^[a-z][a-z0-9-]{1,39}$/;

/** What a streamer's link carries: their code, and the tag of the video or place it stands in. */
export interface CodeLink {
  code: string;
  tag?: string | null;
}

/** The parameters of a streamer's link (T10): `?code=MAYA&s=video-12`. */
export const CODE_PARAM = 'code';
export const TAG_PARAM = 's';

/** Where every sign-up starts (design 7.3), and where the button of a lead's email leads. */
export const JOIN_PATH = '/join';

/** What names the inviter in an invite link (plan 12.1, T49): `/join?ref=MAYA`. */
export const REF_PARAM = 'ref';

/** `creators.handle`, as the database checks it. */
const HANDLE = /^[a-z0-9_]{3,20}$/;

/** Where a buyer finds the games they have (plan 6.5): their receipt leads there. */
export const LIBRARY_PATH = '/library';

/** The contract with a buyer. Its section 23 says who else can help somebody who disagrees with us. */
export const BUYER_TERMS_PATH = '/terms/buyer';

/** Where somebody takes their data along, or deletes their account (plan 14.1, design 7.3). */
export const ACCOUNT_PATH = '/account';

/** What we tell buyers in the EU and the UK about their right to withdraw: receipts link to it. */
export const WITHDRAWAL_PATH = '/terms/withdrawal';

/** A game's page; with a streamer's code, the link that applies it (T10). */
export function gamePath(slug: string, link?: CodeLink): string {
  const path = `/games/${slug}`;
  if (!link) return path;
  const tag = link.tag ? `&${TAG_PARAM}=${encodeURIComponent(link.tag)}` : '';
  return `${path}?${CODE_PARAM}=${encodeURIComponent(link.code)}${tag}`;
}

/** The picture a link to a game's page previews with. */
export function gamePreviewPath(slug: string): string {
  return `${gamePath(slug)}/preview`;
}

/**
 * The slug an address names, or null when it cannot be one. Typed by hand from a stream it may be
 * in capitals: `/games/Horror` is the same page.
 */
export function readGameSlug(raw: string): string | null {
  const slug = raw.toLowerCase();
  return GAME_SLUG.test(slug) ? slug : null;
}

/** The slug of the game whose page `pathname` is; null for every other path, its picture's too. */
export function gameSlugOf(pathname: string): string | null {
  const [, slug] = /^\/games\/([^/]+)\/?$/.exec(pathname) ?? [];
  return slug ? readGameSlug(slug) : null;
}

/** Buying a game: the steps up to the payment (plan 6.1). */
export function checkoutPath(slug: string): string {
  return `/checkout/${slug}`;
}

/** The slug of the game whose checkout `pathname` is; null for every other path. */
export function checkoutSlugOf(pathname: string): string | null {
  const [, slug] = /^\/checkout\/([^/]+)\/?$/.exec(pathname) ?? [];
  return slug ? readGameSlug(slug) : null;
}

/**
 * A streamer's own page: every game with their code applied (plan 9.9, T41). With a tag,
 * `/c/maya?s=profile` (T10).
 */
export function creatorPagePath(handle: string, tag?: string | null): string {
  const path = `/c/${handle}`;
  return tag ? `${path}?${TAG_PARAM}=${encodeURIComponent(tag)}` : path;
}

/** The handle an address names, in any case it was typed, or null when it cannot be one. */
export function readCreatorHandle(raw: string): string | null {
  const handle = raw.toLowerCase();
  return HANDLE.test(handle) ? handle : null;
}

/** The handle a streamer's page is for; null for every other path, its pictures' too. */
export function creatorHandleOf(pathname: string): string | null {
  const [, handle] = /^\/c\/([^/]+)\/?$/.exec(pathname) ?? [];
  return handle ? readCreatorHandle(handle) : null;
}

/** A streamer's channel picture, at our own address (design 5.6). */
export function creatorAvatarPath(handle: string): string {
  return `${creatorPagePath(handle)}/avatar`;
}

/** The picture of a video on a streamer's page, at our own address too. */
export function creatorVideoPicturePath(handle: string, videoId: string): string {
  return `${creatorPagePath(handle)}/videos/${encodeURIComponent(videoId)}`;
}

/** The picture a link to a streamer's page previews with. */
export function creatorPreviewPath(handle: string): string {
  return `${creatorPagePath(handle)}/preview`;
}

/** The link a streamer invites another one with, by their code (P26, T49). */
export function invitePath(code: string): string {
  return `${JOIN_PATH}?${REF_PARAM}=${encodeURIComponent(code)}`;
}

/**
 * The addresses the body of a store page links to. The page's route hands them over, so the same
 * body can be served somewhere else without knowing where that is.
 */
export interface StoreLinks {
  /** All the games together. */
  games: string;
  /** One game's page, or a streamer's link to it. */
  game(slug: string, link?: CodeLink): string;
  /** A streamer's own page, with the tag it was opened with. */
  creator(handle: string, tag?: string | null): string;
  /** The picture on that page. */
  creatorAvatar(handle: string): string;
  /** The picture of a video on that page. */
  creatorVideoPicture(handle: string, videoId: string): string;
  /** Where another streamer joins by the invite of the one with `code`. */
  invite(code: string): string;
  /** Where a game is bought (plan 6.1). */
  checkout(slug: string): string;
  /** Where a buyer finds the games they have. */
  library: string;
  /** Where the code field is posted. */
  applyCode: string;
  /** Where "Remove code" is posted. */
  removeCode: string;
  /** Where the notify-me form is posted. */
  notify: string;
  /** What happens to an address typed there. */
  privacy: string;
}

export const storeLinks: StoreLinks = {
  games: '/#games',
  game: gamePath,
  creator: creatorPagePath,
  creatorAvatar: creatorAvatarPath,
  creatorVideoPicture: creatorVideoPicturePath,
  invite: invitePath,
  checkout: checkoutPath,
  library: LIBRARY_PATH,
  applyCode: '/code/apply',
  removeCode: '/code/remove',
  notify: '/notify',
  privacy: '/privacy',
};
