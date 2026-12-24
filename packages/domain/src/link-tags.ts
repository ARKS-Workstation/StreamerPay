/**
 * The tag a streamer gives a link they are about to put somewhere: `&s=panel` (plan 9.3, design
 * 7.2 Tagged-link maker). It says which video, panel or post a visit came from, for statistics,
 * and never decides who earns (T10).
 */
export const LINK_TAG_MAX = 32;

const LINK_TAG = new RegExp(`^[a-z0-9_-]{1,${LINK_TAG_MAX}}$`);

/** What the maker's field holds once `typed` is typed in it: capitals turn small on the way in. */
export function writeLinkTag(typed: string): string {
  return typed.toLowerCase();
}

export function isLinkTag(tag: string): boolean {
  return LINK_TAG.test(tag);
}
