import { E3_LAUNCH_DRAFT, LAUNCH_CODE_DRAFT, LAUNCH_DRAFT } from './launch-drafts';
import { E3_PLAYTEST_DRAFT, PLAYTEST_INVITE_DRAFT } from './playtest-drafts';

/**
 * What the steps that are news of a game may and must have beside those of any message: the drafts are
 * in `playtest-drafts.ts` and `launch-drafts.ts`, and `checkVariant` holds every wording to it.
 */
const SLOTS: Readonly<Record<string, readonly string[]>> = {
  [E3_PLAYTEST_DRAFT.step]: ['game'],
  [PLAYTEST_INVITE_DRAFT.step]: ['game', 'playtest_end'],
  [E3_LAUNCH_DRAFT.step]: ['game'],
  [LAUNCH_CODE_DRAFT.step]: ['game', 'code'],
  [LAUNCH_DRAFT.step]: ['game'],
};

/** The slots that a step with news of a game has and no other: the game, a playtest's end, a code. */
export const newsSlots = (step: string): readonly string[] =>
  Object.hasOwn(SLOTS, step) ? (SLOTS[step] ?? []) : [];

const NEEDED: Readonly<Record<string, readonly string[]>> = {
  // We promise to tell creators when a playtest ends (Game Licence 10.6), and this is where we do.
  [PLAYTEST_INVITE_DRAFT.step]: ['playtest_end'],
  // The button applies it, so the words say whose it is and what it does.
  [LAUNCH_CODE_DRAFT.step]: ['code'],
};

/** The slots that the body of a step must have. */
export const slotsNeeded = (step: string): readonly string[] =>
  Object.hasOwn(NEEDED, step) ? (NEEDED[step] ?? []) : [];

const LAUNCHES: ReadonlySet<string> = new Set([
  PLAYTEST_INVITE_DRAFT.step,
  LAUNCH_CODE_DRAFT.step,
  LAUNCH_DRAFT.step,
]);

/** Whether a wording is laid out as a Launch, with its one paragraph (design 10.2), not a Note. */
export const isLaunchStep = (step: string): boolean => LAUNCHES.has(step);
