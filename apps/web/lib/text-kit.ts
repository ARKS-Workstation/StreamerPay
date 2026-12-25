import { terms } from '@sp/config';
import { isPreLaunch, type StoreGame } from '@sp/db';
import type { TextKitFor } from '@sp/domain';

import { webPublicOrigin } from './env';

/** What the texts to paste with `game` are written for; `free` has the games the creator got free. */
export const kitFor = (
  game: StoreGame,
  { code, free }: { code: string; free: ReadonlySet<string> },
): TextKitFor => ({
  game,
  code,
  origin: webPublicOrigin(),
  preLaunch: isPreLaunch(game),
  cheaper: terms.code_discount_bps > 0,
  freeCopy: free.has(game.slug),
});
