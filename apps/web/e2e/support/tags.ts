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

/**
 * The tag of a check that turns something off for everybody, as a founder does with a kill switch, or
 * for the one founder whom all checks sign in as. The others would find it off, so these run with those
 * above.
 */
export const TURNS_OFF = '@turns-off';
