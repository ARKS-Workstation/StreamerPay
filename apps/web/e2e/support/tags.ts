/**
 * The tag of a check that renames, launches or retires a game for a moment. There are only three,
 * and every store page shows them, so these run on their own after the others: the `games` project
 * in `playwright.config.ts`.
 */
export const CHANGES_GAMES = '@changes-games';

/**
 * The tag of a check that puts something in the founder queue and needs it to stay there. There is one
 * queue, and the checks of its page empty it before each of theirs, so these run with those above.
 */
export const NEEDS_QUEUE = '@needs-queue';
