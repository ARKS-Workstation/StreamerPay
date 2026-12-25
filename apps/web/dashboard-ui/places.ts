/** The key that copies a game's link, by the game's place on the dashboard (design 8.2). */
export const gameKey = (at: number): string | undefined => (at < 3 ? String(at + 1) : undefined);

/** Parts of the dashboard other pages and shortcuts lead to, by the id of their section. */
export const TAGGED_LINK_ID = 'tagged-link';
export const SHORTCUTS_ID = 'shortcuts';
export const CLOSE_ACCOUNT_ID = 'close-account';
export const UNLOCKS_ID = 'unlocks';
export const PERKS_ID = 'perks';
